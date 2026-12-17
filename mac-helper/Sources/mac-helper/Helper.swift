import ApplicationServices
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

/// Owns the view state, the capture stream and the encoder. Everything runs on `queue`.
final class Helper: NSObject, SCStreamOutput, SCStreamDelegate {
    private let queue = DispatchQueue(label: "mac-helper.state")
    private let writer = RecordWriter()

    private let displays: [Display]
    private var scDisplays: [CGDirectDisplayID: SCDisplay] = [:]

    private var view: ViewState
    private var captured: Int // the display the stream is configured for
    private var switching = false // a display change is in flight: frames are from a mixed configuration

    private var stream: SCStream?
    private var encoder: Encoder?
    private var cropper: Cropper?
    private var lastBuffer: CVPixelBuffer? // the whole display, as last captured
    private var lastPTS = CMTime.invalid
    private var needKey = true
    private var viewGeneration = 0
    private var encodedView: ViewState?
    private var lastEncodeAt = DispatchTime(uptimeNanoseconds: 0)
    private var recropPending = false

    private var timer: DispatchSourceTimer?
    private var ticks = 0
    private var lastStatus: Status?

    /// Skydive and the microphone are reached through other processes, which can be slow or hung.
    /// They get their own queue so that a frame never waits for them.
    private let skydiveQueue = DispatchQueue(label: "mac-helper.skydive")
    private var skydiveState = Skydive.State.off
    private var followedCursor = CGPoint(x: -1, y: -1)

    override init() {
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        CGGetActiveDisplayList(UInt32(ids.count), &ids, &count)
        // Left to right, so display.prev and display.next match where the displays sit.
        displays = ids.prefix(Int(count))
            .map { Display(id: $0, bounds: CGDisplayBounds($0)) }
            .sorted { ($0.bounds.minX, $0.bounds.minY) < ($1.bounds.minX, $1.bounds.minY) }
        let main = displays.firstIndex { $0.id == CGMainDisplayID() } ?? 0
        view = ViewState.make(display: main, side: .greatestFiniteMagnitude, displays: displays,
                              cursor: Helper.cursor(), previous: nil)
        captured = main
        super.init()
    }

    func start() {
        queue.async { [self] in
            encoder = Encoder(bitrate: Video.bitrate) { [self] key, captureMs, view, unit in
                writer.video(key: key, captureMs: captureMs, view: view, accessUnit: unit)
                if unit.count > Helper.refinedBytes { queue.async { [self] in lastGainAt = .now() } }
            }
            if encoder == nil { writer.log("could not create the H.264 encoder") }
            for problem in encoder?.problems ?? [] { writer.log(problem) }
            cropper = Cropper()
            if cropper == nil { writer.log("could not create the picture buffers") }
            // A helper that died during a talk left Skydive listening and the input on the virtual microphone.
            skydiveQueue.async { [self] in
                for problem in Skydive.closeOpenTalk() { writer.log(problem) }
            }
            sendStatus(force: true)
            refreshSkydive()
            startTimer()
            guard CGPreflightScreenCaptureAccess() else {
                writer.log("Screen Recording is not granted. Grant it in System Settings, then restart the helper.")
                return
            }
            loadShareableDisplays()
        }
    }

    func handle(line: String) {
        guard let command = Command(line: line) else {
            if !line.trimmingCharacters(in: .whitespaces).isEmpty { writer.log("ignored input: \(line)") }
            return
        }
        queue.async { [self] in
            switch command {
            case .step(let step): apply(step)
            case .view(let display, let side): setView(display: display, side: side)
            case .zoom(let factor): zoom(by: factor)
            case .pan(let dx, let dy):
                view = view.panned(dx: dx, dy: dy, displays: displays)
                viewChanged()
            case .keyframe: keyFrameNow()
            case .bitrate(let bitrate): encoder?.setBitrate(min(max(bitrate, 50_000), 5_000_000))
            case .skydive(let action): skydive(action)
            }
        }
    }

    func shutdown() {
        skydiveQueue.sync { _ = Skydive.closeOpenTalk() }
        queue.async { [self] in
            timer?.cancel()
            guard let stream else { exit(0) }
            stream.stopCapture { _ in exit(0) }
            queue.asyncAfter(deadline: .now() + 1) { exit(0) }
        }
    }

    // MARK: View state

    private func setView(display: Int, side: CGFloat) {
        view = ViewState.make(display: display, side: side, displays: displays, cursor: Helper.cursor(), previous: view)
        viewChanged()
        sendStatus(force: true)
    }

    private func zoom(by factor: CGFloat) {
        view = view.zoomed(by: factor, cursor: Helper.cursor(), displays: displays)
        viewChanged()
        // Nothing to change at either end: the sender still hears back.
        sendStatus(force: true)
    }

    /// A step relative to the current view. Steps run one after another on `queue`, so none is lost.
    private func apply(_ step: ViewStep) {
        // A single display has no other to go to: the sender still hears back.
        if displays.count == 1, step == .displayNext || step == .displayPrev { return sendStatus(force: true) }
        // A whole display stays whole on the next one, whatever their sizes.
        let side = view.zoomName(displays: displays) == "wide" ? .greatestFiniteMagnitude : view.side
        switch step {
        case .displayNext: setView(display: (view.display + 1) % displays.count, side: side)
        case .displayPrev: setView(display: (view.display + displays.count - 1) % displays.count, side: side)
        case .zoomIn: zoom(by: ViewState.step)
        case .zoomOut: zoom(by: 1 / ViewState.step)
        }
    }

    private static func cursor() -> CGPoint {
        CGEvent(source: nil)?.location ?? CGPoint(x: -1, y: -1)
    }

    /// The view follows the cursor only when the cursor moves. A view the wearer dragged away stays put
    /// until then, and comes back to the cursor when something, such as Skydive, moves it.
    private func followCursor() {
        let cursor = Helper.cursor()
        guard cursor != followedCursor else { return }
        followedCursor = cursor
        view = view.following(cursor: cursor, displays: displays)
    }

    private func startTimer() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(33))
        timer.setEventHandler { [self] in
            followCursor()
            viewChanged()
            ticks += 1
            if ticks % 30 == 0 { refreshSkydive() } // once a second. The status that follows also picks up permission changes
        }
        timer.resume()
        self.timer = timer
    }

    // MARK: Capture

    private func loadShareableDisplays() {
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [self] content, error in
            queue.async { [self] in
                guard let content else {
                    writer.log("could not list displays: \(error?.localizedDescription ?? "unknown error")")
                    return
                }
                scDisplays = Dictionary(content.displays.map { ($0.displayID, $0) }, uniquingKeysWith: { a, _ in a })
                startStream()
            }
        }
    }

    /// The whole display at its own pixel size. The view is cut out of it afterwards, by `Cropper`.
    private func configuration(for display: Int) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        let id = displays[display].id
        let mode = CGDisplayCopyDisplayMode(id)
        config.width = mode?.pixelWidth ?? Int(displays[display].bounds.width)
        config.height = mode?.pixelHeight ?? Int(displays[display].bounds.height)
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(Video.fps))
        config.showsCursor = true
        config.queueDepth = 5
        return config
    }

    private func filter(for display: Int) -> SCContentFilter? {
        scDisplays[displays[display].id].map { SCContentFilter(display: $0, excludingWindows: []) }
    }

    private func startStream() {
        guard let filter = filter(for: view.display) else {
            writer.log("display \(view.display) cannot be captured")
            return
        }
        let stream = SCStream(filter: filter, configuration: configuration(for: view.display), delegate: self)
        do {
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        } catch {
            writer.log("could not attach to the capture stream: \(error.localizedDescription)")
            return
        }
        self.stream = stream
        captured = view.display
        needKey = true
        stream.startCapture { [self] error in
            if let error { writer.log("capture did not start: \(error.localizedDescription)") }
        }
    }

    /// The view changed, or may have. Another display means a new capture. Anything else is the last
    /// captured display cut again, at once, without waiting for the screen to change.
    private func viewChanged() {
        switchDisplay()
        guard view != encodedView, !recropPending else { return }
        let sinceLast = DispatchTime.now().uptimeNanoseconds - lastEncodeAt.uptimeNanoseconds
        if sinceLast >= Helper.recropGapNs { return recrop() }
        recropPending = true
        queue.asyncAfter(deadline: lastEncodeAt + .nanoseconds(Int(Helper.recropGapNs))) { [self] in
            recropPending = false
            if view != encodedView { recrop() }
        }
    }

    /// A drag sends a pan for every frame the glasses paint. More pictures than that would only queue up.
    private static let recropGapNs: UInt64 = 12_000_000

    private func recrop() {
        encode(pts: CMClockGetTime(CMClockGetHostTimeClock()))
    }

    /// Points the stream at the display of `view`. One change is in flight at a time; later ones coalesce.
    private func switchDisplay() {
        let target = view.display
        guard let stream, !switching, target != captured, let filter = filter(for: target) else { return }
        switching = true
        let finish: (Error?) -> Void = { [self] error in
            queue.async { [self] in
                if let error { writer.log("capture update failed: \(error.localizedDescription)") }
                captured = target
                switching = false
                lastBuffer = nil
                needKey = true
                viewGeneration += 1
                snapshotIfNoFrame(target, generation: viewGeneration)
                viewChanged()
            }
        }
        stream.updateConfiguration(configuration(for: target)) { error in
            if let error { return finish(error) }
            stream.updateContentFilter(filter, completionHandler: finish)
        }
    }

    /// A still display may send nothing after a display change, so the first frame is fetched if none comes.
    private func snapshotIfNoFrame(_ display: Int, generation: Int) {
        queue.asyncAfter(deadline: .now() + .milliseconds(100)) { [self] in
            guard generation == viewGeneration, lastBuffer == nil, let filter = filter(for: display) else { return }
            SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: configuration(for: display)) { [self] sample, error in
                queue.async { [self] in
                    guard generation == viewGeneration, lastBuffer == nil else { return }
                    guard let pixelBuffer = sample?.imageBuffer else {
                        writer.log("no frame after the display change: \(error?.localizedDescription ?? "empty snapshot")")
                        return
                    }
                    lastBuffer = pixelBuffer
                    encode(pts: CMClockGetTime(CMClockGetHostTimeClock()))
                }
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, !switching, sampleBuffer.isValid,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let pixelBuffer = sampleBuffer.imageBuffer else { return }
        lastBuffer = pixelBuffer
        followCursor()
        encode(pts: sampleBuffer.presentationTimeStamp)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        writer.log("capture stopped: \(error.localizedDescription)")
        exit(1)
    }

    // MARK: Encode

    /// The screen may be still, so answer from the last frame instead of waiting for the next one.
    private func keyFrameNow() {
        needKey = true
        encode(pts: CMClockGetTime(CMClockGetHostTimeClock()))
    }

    /// The encoder holds a changing picture to the bitrate, so the frame a change ends on is soft, and small text
    /// in it cannot be read. Given the same picture again it spends the next frames' share on what is still
    /// missing. So a picture that stopped changing is sent again, at the frame rate, for as long as that adds
    /// something: until no frame has been larger than `refinedBytes` for `refinedAfterMs`. How fast the picture
    /// gets sharp is set by the bitrate alone.
    /// The first repeat is always sent: some decoders, the one in the glasses among them, show a frame only once
    /// the next one arrives, so without it the picture would stay one change behind.
    private static let refinedBytes = 600
    private static let refinedAfterMs = 1000
    private static let refineForMs = 8000
    private static let frameNs = UInt64(1_000_000_000 / Video.fps)
    private var lastGainAt = DispatchTime(uptimeNanoseconds: 0)
    private var lastChangeAt = DispatchTime(uptimeNanoseconds: 0)
    private var refining = false

    private func refine() {
        let now = DispatchTime.now().uptimeNanoseconds
        let sinceChange = now - lastChangeAt.uptimeNanoseconds
        // A change in the last frame interval has made its own frame.
        if sinceChange >= Helper.frameNs - 2_000_000 { encode(pts: CMClockGetTime(CMClockGetHostTimeClock()), change: false) }
        let gaining = now - lastGainAt.uptimeNanoseconds < UInt64(Helper.refinedAfterMs) * 1_000_000
        guard gaining, sinceChange < UInt64(Helper.refineForMs) * 1_000_000 else { return refining = false }
        queue.asyncAfter(deadline: .now() + .nanoseconds(Int(Helper.frameNs))) { [self] in refine() }
    }

    /// Encodes the view of the last captured display. `change`: the picture may differ from the one before.
    private func encode(pts: CMTime, change: Bool = true) {
        guard let encoder, let cropper, let lastBuffer, !switching, view.display == captured else { return }
        let display = displays[view.display]
        guard let picture = cropper.picture(from: lastBuffer, crop: view.crop, displaySize: display.size) else {
            return writer.log("could not cut the view out of the display")
        }
        if change {
            lastChangeAt = .now()
            if !refining {
                refining = true
                queue.asyncAfter(deadline: .now() + .nanoseconds(Int(Helper.frameNs))) { [self] in refine() }
            }
        }
        let hostNow = CMClockGetTime(CMClockGetHostTimeClock())
        let ageMs = max(0, CMTimeGetSeconds(hostNow - pts) * 1000)
        let captureMs = Date().timeIntervalSince1970 * 1000 - ageMs
        var stamp = pts
        if lastPTS.isValid, stamp <= lastPTS { stamp = lastPTS + CMTime(value: 1, timescale: 1000) }
        lastPTS = stamp
        let cursor = Helper.cursor()
        let shown = FrameView(
            crop: view.crop,
            cursor: display.bounds.contains(cursor) ? CGPoint(x: cursor.x - display.bounds.minX, y: cursor.y - display.bounds.minY) : nil)
        let status = encoder.encode(picture, pts: stamp, captureMs: captureMs, view: shown, forceKey: needKey)
        if status == noErr { needKey = false } else { writer.log("encode failed: \(status)") }
        encodedView = view
        lastEncodeAt = .now()
    }

    // MARK: Status and Skydive

    private func sendStatus(force: Bool) {
        let status = Status(
            view: .init(display: view.display, zoom: view.zoomName(displays: displays)),
            displaySize: .init(width: Int(displays[view.display].size.width), height: Int(displays[view.display].size.height)),
            displayCount: displays.count,
            screenCapture: CGPreflightScreenCaptureAccess(),
            accessibility: AXIsProcessTrusted(),
            skydive: skydiveState.rawValue)
        guard force || status != lastStatus else { return }
        lastStatus = status
        writer.status(status)
    }

    private func refreshSkydive() {
        skydiveQueue.async { [self] in
            let state = Skydive.state()
            queue.async { [self] in
                skydiveState = state
                sendStatus(force: false)
            }
        }
    }

    private func skydive(_ action: Skydive.Action) {
        skydiveQueue.async { [self] in
            guard AXIsProcessTrusted() else {
                return writer.log("Accessibility is not granted, so Skydive was not told \(action.rawValue).")
            }
            // Skydive listens to the Mac's input, so that is the virtual microphone for as long as the voice session is open.
            if action == .voiceStart, let problem = MicRoute.engage() { writer.log("voice.start: \(problem)") }
            if let problem = Skydive.perform(action) { writer.log("\(action.rawValue): \(problem)") }
            if action != .voiceStart, let problem = MicRoute.release() { writer.log("\(action.rawValue): \(problem)") }
        }
        refreshSkydive()
    }
}
