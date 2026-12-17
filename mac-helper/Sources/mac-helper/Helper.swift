import ApplicationServices
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

/// Owns the view state, the capture stream and the encoder, and touches them on `queue` only.
/// Skydive and the microphone have `skydiveQueue`. The encoder hands each frame over on a thread of
/// VideoToolbox, which writes it out and reports back to `queue`.
final class Helper: NSObject, SCStreamOutput, SCStreamDelegate {
    private let queue = DispatchQueue(label: "mac-helper.state", qos: .userInteractive)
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
    private var bitrate = Video.bitrate
    private var encoderWorks = false // it has delivered a frame
    private var viewGeneration = 0
    private var encodedView: ViewState?
    private var encodedCursor: CGPoint?
    private var lastEncodeAt = DispatchTime(uptimeNanoseconds: 0)
    private var recropPending = false

    private var timer: DispatchSourceTimer?
    private var lastStatus: Status?

    /// Skydive and the microphone are reached through other processes, which can be slow or hung.
    /// They get their own queue so that a frame never waits for them.
    private let skydiveQueue = DispatchQueue(label: "mac-helper.skydive")
    private var skydiveState = Skydive.State.off
    private var followedCursor = CGPoint(x: -1, y: -1)

    override init() {
        displays = Helper.activeDisplays()
        guard !displays.isEmpty else {
            writer.log("this Mac has no active display")
            exit(1)
        }
        let main = displays.firstIndex { $0.id == CGMainDisplayID() } ?? 0
        view = ViewState.make(display: main, side: Zoom.wide.side, displays: displays, cursor: Helper.cursor(), previous: nil)
        captured = main
        super.init()
    }

    /// Left to right, so display.prev and display.next match where the displays sit.
    private static func activeDisplays() -> [Display] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        CGGetActiveDisplayList(UInt32(ids.count), &ids, &count)
        return ids.prefix(Int(count))
            .map { Display(id: $0, bounds: CGDisplayBounds($0)) }
            .sorted { ($0.bounds.minX, $0.bounds.minY) < ($1.bounds.minX, $1.bounds.minY) }
    }

    func start() {
        writer.readerGone = { [unowned self] in shutdown(code: 0) }
        queue.async { [self] in
            encoder = makeEncoder()
            cropper = Cropper()
            if cropper == nil { writer.log("could not create the picture buffers") }
            // A helper that died during a talk left Skydive listening and the input on the virtual microphone.
            skydiveQueue.async { [self] in
                for problem in Skydive.closeOpenTalk() { writer.log(problem) }
            }
            sendStatus(force: true)
            refreshSkydive()
            startTimer()
            // macOS shows its own request for each permission that is missing, in the name of the app that started the bridge.
            AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary)
            guard CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() else {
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
            case .bitrate(let wanted):
                bitrate = min(max(wanted, 50_000), 5_000_000)
                encoder?.setBitrate(bitrate)
            case .skydive(let action): skydive(action)
            }
        }
    }

    /// The one way out, from any thread. A talk still open is closed first, behind whatever Skydive is being
    /// told at that moment. `skydiveQueue` runs one block at a time and this one never returns, so of several
    /// calls only the first does anything.
    func shutdown(code: Int32) {
        skydiveQueue.async { [self] in
            Skydive.closeOpenTalk()
            let stopped = DispatchSemaphore(value: 0)
            queue.async { [self] in
                timer?.cancel()
                guard let stream else { stopped.signal(); return }
                stream.stopCapture { _ in stopped.signal() }
            }
            _ = stopped.wait(timeout: .now() + 1)
            exit(code)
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
        let side = view.zoom(displays: displays) == .wide ? Zoom.wide.side : view.side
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
        timer.schedule(deadline: .now() + 1, repeating: .seconds(1))
        timer.setEventHandler { [self] in
            // The status that follows also says when Accessibility was granted or taken away.
            refreshSkydive()
            // The displays are read once, at the start. Another arrangement gets another helper: the bridge starts it.
            if Helper.activeDisplays() != displays {
                writer.log("the displays changed")
                shutdown(code: 0)
            }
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
        if sinceLast >= Helper.recropGapNs { return encode() }
        recropPending = true
        queue.asyncAfter(deadline: lastEncodeAt + .nanoseconds(Int(Helper.recropGapNs))) { [self] in
            recropPending = false
            if view != encodedView { encode() }
        }
    }

    /// A drag sends a pan for every frame the glasses paint. More pictures than that would only queue up.
    private static let recropGapNs: UInt64 = 12_000_000

    /// Points the stream at the display of `view`. One change is in flight at a time; later ones coalesce.
    private func switchDisplay() {
        let target = view.display
        guard let stream, !switching, target != captured, let filter = filter(for: target) else { return }
        switching = true
        let finish: (Error?) -> Void = { [self] error in
            queue.async { [self] in
                switching = false
                if let error {
                    writer.log("capture update failed: \(error.localizedDescription)")
                    // The capture is still of the old display, so the view goes back to what was last shown of it.
                    stream.updateConfiguration(configuration(for: captured)) { _ in }
                    view = encodedView.flatMap { $0.display == captured ? $0 : nil }
                        ?? .make(display: captured, side: Zoom.wide.side, displays: displays, cursor: Helper.cursor(), previous: nil)
                    return sendStatus(force: true)
                }
                captured = target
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
                    encode()
                }
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, !switching, sampleBuffer.isValid,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first, let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let pixelBuffer = sampleBuffer.imageBuffer else { return }
        lastBuffer = pixelBuffer
        followCursor()
        if changedOutsideView(info[.dirtyRects], in: pixelBuffer) { return }
        encode(pts: sampleBuffer.presentationTimeStamp)
    }

    /// The capture is of the whole display and says what changed on it, in pixels of its buffer. When all of
    /// that is outside the view and the view is where it was, the frame would be the picture already sent.
    /// No list, or an empty one, says nothing: then the frame is encoded.
    private func changedOutsideView(_ dirtyRects: Any?, in buffer: CVPixelBuffer) -> Bool {
        let display = displays[view.display]
        guard !needKey, view == encodedView, display.local(Helper.cursor()) == encodedCursor,
              let rects = dirtyRects as? [NSDictionary], !rects.isEmpty else { return false }
        let size = display.size
        let toPixels = CGAffineTransform(scaleX: CGFloat(CVPixelBufferGetWidth(buffer)) / size.width, y: CGFloat(CVPixelBufferGetHeight(buffer)) / size.height)
        // The cropper rounds the view to even pixels.
        let crop = view.crop.applying(toPixels).insetBy(dx: -2, dy: -2)
        return rects.allSatisfy { CGRect(dictionaryRepresentation: $0).map { !$0.intersects(crop) } ?? false }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        writer.log("capture stopped: \(error.localizedDescription)")
        shutdown(code: 1)
    }

    // MARK: Encode

    /// The screen may be still, so answer from the last frame instead of waiting for the next one.
    private func keyFrameNow() {
        needKey = true
        encode()
    }

    /// The encoder holds a changing picture to the bitrate, so the frame a change ends on is soft, and small text
    /// in it cannot be read. Given the same picture again it spends the next frames' share on what is still
    /// missing. So a picture that stopped changing is sent again, at the frame rate, for as long as that adds
    /// something: until no frame has been larger than `refinedBytes` for `refinedAfterMs`. How fast the picture
    /// gets sharp is set by the bitrate alone. `refinedBytes` is not scaled with it: at 100 kbps a scaled limit
    /// sent half again as many frames and the picture was no sharper after 4 s.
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
        if sinceChange >= Helper.frameNs - 2_000_000 { encode(change: false) }
        let gaining = now - lastGainAt.uptimeNanoseconds < UInt64(Helper.refinedAfterMs) * 1_000_000
        guard gaining, sinceChange < UInt64(Helper.refineForMs) * 1_000_000 else { return refining = false }
        queue.asyncAfter(deadline: .now() + .nanoseconds(Int(Helper.frameNs))) { [self] in refine() }
    }

    /// Encodes the view of the last captured display. `pts`: when that display was captured, nil for a picture
    /// made now from one captured earlier. `change`: the picture may differ from the one before.
    private func encode(pts: CMTime? = nil, change: Bool = true) {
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
        let ageMs = pts.map { max(0, CMTimeGetSeconds(hostNow - $0) * 1000) } ?? 0
        let captureMs = Date().timeIntervalSince1970 * 1000 - ageMs
        var stamp = pts ?? hostNow
        if lastPTS.isValid, stamp <= lastPTS { stamp = lastPTS + CMTime(value: 1, timescale: 1000) }
        lastPTS = stamp
        let shown = FrameView(crop: view.crop, cursor: display.local(Helper.cursor()))
        let key = needKey
        needKey = false
        let status = encoder.encode(picture, pts: stamp, captureMs: captureMs, view: shown, forceKey: key)
        if status != noErr { frameLost(by: encoder, status, key: key) }
        encodedView = view
        encodedCursor = shown.cursor
        lastEncodeAt = .now()
    }

    private func makeEncoder() -> Encoder? {
        encoderWorks = false
        let encoder = Encoder(bitrate: bitrate, emit: { [self] key, captureMs, view, unit in
            writer.video(key: key, captureMs: captureMs, view: view, accessUnit: unit)
            queue.async { [self] in
                encoderWorks = true
                if unit.count > Helper.refinedBytes { lastGainAt = .now() }
            }
        }, lost: { [self] encoder, status, key in
            queue.async { [self] in frameLost(by: encoder, status, key: key) }
        })
        if encoder == nil { writer.log("could not create the H.264 encoder") }
        for problem in encoder?.problems ?? [] { writer.log(problem) }
        return encoder
    }

    /// A frame that did not come out: refused, failed with `status`, or dropped (noErr). After an error the
    /// decoder may have missed a picture the encoder builds on, and a lost key frame is still owed, so the next
    /// frame is a key frame. The time counts as a gain, which keeps a running refine loop sending.
    /// A session can become invalid for good, as when the hardware encoder is reset under it. An encoder that
    /// has worked is then replaced. One that never has is given up, or this would repeat 30 times a second.
    private func frameLost(by encoder: Encoder, _ status: OSStatus, key: Bool) {
        guard encoder === self.encoder else { return }
        writer.log("the encoder lost a frame: \(status)")
        if key || status != noErr { needKey = true }
        lastGainAt = .now()
        guard status == kVTInvalidSessionErr else { return }
        if !encoderWorks { writer.log("a new encoder is no better. No more video from this helper.") }
        self.encoder = encoderWorks ? makeEncoder() : nil
    }

    // MARK: Status and Skydive

    private func sendStatus(force: Bool) {
        let status = Status(
            view: .init(display: view.display, zoom: view.zoom(displays: displays)),
            displaySize: .init(width: Int(displays[view.display].size.width), height: Int(displays[view.display].size.height)),
            displayCount: displays.count,
            screenCapture: CGPreflightScreenCaptureAccess(),
            accessibility: AXIsProcessTrusted(),
            skydive: skydiveState)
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
            // Without it Skydive would listen to the room, and nothing here would end that.
            if action == .voiceStart, let problem = MicRoute.engage() {
                MicRoute.release()
                return writer.log("voice.start: \(problem)")
            }
            let failure = Skydive.perform(action)
            if let failure { writer.log("\(action.rawValue): \(failure)") }
            if action != .voiceStart || failure != nil, let problem = MicRoute.release() { writer.log("\(action.rawValue): \(problem)") }
        }
        refreshSkydive()
    }
}
