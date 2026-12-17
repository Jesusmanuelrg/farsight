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
    private var applied: ViewState? // what the stream is configured for
    private var updating = false
    private var holdFrames = false // a view change is in flight: frames are from a mixed configuration

    private var stream: SCStream?
    private var encoder: Encoder?
    private var lastBuffer: CVPixelBuffer?
    private var lastPTS = CMTime.invalid
    private var needKey = true
    private var viewGeneration = 0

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
        view = ViewState.make(display: main, zoom: .wide, displays: displays,
                              cursor: Helper.cursor(), previous: nil)
        super.init()
    }

    func start() {
        queue.async { [self] in
            encoder = Encoder(bitrate: Video.bitrate) { [writer] key, captureMs, unit in
                writer.video(key: key, captureMs: captureMs, accessUnit: unit)
            }
            if encoder == nil { writer.log("could not create the H.264 encoder") }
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
            case .view(let display, let zoom): setView(display: display, zoom: zoom)
            case .pan(let dx, let dy):
                view = view.panned(dx: dx, dy: dy, displays: displays)
                reconcile()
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

    private func setView(display: Int, zoom: Zoom) {
        view = ViewState.make(display: display, zoom: zoom, displays: displays, cursor: Helper.cursor(), previous: view)
        reconcile()
        sendStatus(force: true)
    }

    /// A step relative to the current view. Steps run one after another on `queue`, so none is lost.
    private func apply(_ step: ViewStep) {
        var display = view.display
        var zoom = view.zoom
        switch step {
        case .displayNext: display = (display + 1) % displays.count
        case .displayPrev: display = (display + displays.count - 1) % displays.count
        case .zoomIn: zoom = zoom.stepped(1)
        case .zoomOut: zoom = zoom.stepped(-1)
        }
        // Nothing to change (zoom at an end, single display): the sender still hears back.
        if display == view.display && zoom == view.zoom { return sendStatus(force: true) }
        setView(display: display, zoom: zoom)
    }

    private static func cursor() -> CGPoint {
        CGEvent(source: nil)?.location ?? CGPoint(x: -1, y: -1)
    }

    private func startTimer() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(33))
        timer.setEventHandler { [self] in
            // The view follows the cursor only when the cursor moves. A view the wearer dragged away stays put
            // until then, and comes back to the cursor when something, such as Skydive, moves it.
            let cursor = Helper.cursor()
            if cursor != followedCursor {
                followedCursor = cursor
                view = view.following(cursor: cursor, displays: displays)
            }
            reconcile()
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
                startStream(view)
            }
        }
    }

    private func configuration(for state: ViewState) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = Video.width
        config.height = Video.height
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(Video.fps))
        config.showsCursor = true
        config.queueDepth = 5
        config.scalesToFit = true
        config.backgroundColor = CGColor.black
        config.sourceRect = state.crop
        config.destinationRect = state.destinationRect
        return config
    }

    private func filter(for state: ViewState) -> SCContentFilter? {
        scDisplays[displays[state.display].id].map { SCContentFilter(display: $0, excludingWindows: []) }
    }

    private func startStream(_ state: ViewState) {
        guard let filter = filter(for: state) else {
            writer.log("display \(state.display) cannot be captured")
            return
        }
        let stream = SCStream(filter: filter, configuration: configuration(for: state), delegate: self)
        do {
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        } catch {
            writer.log("could not attach to the capture stream: \(error.localizedDescription)")
            return
        }
        self.stream = stream
        applied = state
        needKey = true
        stream.startCapture { [self] error in
            if let error { writer.log("capture did not start: \(error.localizedDescription)") }
        }
    }

    /// Brings the stream in line with `view`. One update is in flight at a time; later changes coalesce.
    private func reconcile() {
        let state = view
        guard let stream, let applied, !updating, state != applied else { return }
        let viewChanged = state.display != applied.display || state.zoom != applied.zoom
        updating = true
        holdFrames = viewChanged
        let config = configuration(for: state)
        let finish: (Error?) -> Void = { [self] error in
            queue.async { [self] in
                if let error { writer.log("capture update failed: \(error.localizedDescription)") }
                self.applied = state
                updating = false
                if viewChanged {
                    holdFrames = false
                    lastBuffer = nil
                    needKey = true
                    viewGeneration += 1
                    snapshotIfNoFrame(state, generation: viewGeneration)
                }
                reconcile()
            }
        }
        if state.display != applied.display, let filter = filter(for: state) {
            stream.updateConfiguration(config) { error in
                if let error { return finish(error) }
                stream.updateContentFilter(filter, completionHandler: finish)
            }
        } else {
            stream.updateConfiguration(config, completionHandler: finish)
        }
    }

    /// A still display may send nothing after a view change, so the first frame is fetched if none comes.
    private func snapshotIfNoFrame(_ state: ViewState, generation: Int) {
        queue.asyncAfter(deadline: .now() + .milliseconds(100)) { [self] in
            guard generation == viewGeneration, lastBuffer == nil, let filter = filter(for: state) else { return }
            SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: configuration(for: state)) { [self] sample, error in
                queue.async { [self] in
                    guard generation == viewGeneration, lastBuffer == nil else { return }
                    guard let pixelBuffer = sample?.imageBuffer else {
                        writer.log("no frame after the view change: \(error?.localizedDescription ?? "empty snapshot")")
                        return
                    }
                    lastBuffer = pixelBuffer
                    encode(pixelBuffer, pts: CMClockGetTime(CMClockGetHostTimeClock()))
                }
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, !holdFrames, sampleBuffer.isValid,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let pixelBuffer = sampleBuffer.imageBuffer else { return }
        lastBuffer = pixelBuffer
        encode(pixelBuffer, pts: sampleBuffer.presentationTimeStamp)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        writer.log("capture stopped: \(error.localizedDescription)")
        exit(1)
    }

    // MARK: Encode

    /// The screen may be still, so answer from the last frame instead of waiting for the next one.
    private func keyFrameNow() {
        needKey = true
        if let lastBuffer { encode(lastBuffer, pts: CMClockGetTime(CMClockGetHostTimeClock())) }
    }

    /// Some decoders, the one in the glasses among them, show a frame only once the next one arrives.
    /// On a screen that went still the newest frame would never show, so the picture stays one change behind.
    /// A short while after the last real frame, the same picture is sent once more to push it out. It costs a few bytes.
    private static let pushOutAfterMs = 50
    private var pushOutGeneration = 0

    private func encode(_ pixelBuffer: CVPixelBuffer, pts: CMTime, pushOut: Bool = false) {
        guard let encoder else { return }
        pushOutGeneration += 1
        if !pushOut {
            let generation = pushOutGeneration
            queue.asyncAfter(deadline: .now() + .milliseconds(Helper.pushOutAfterMs)) { [self] in
                guard generation == pushOutGeneration, let lastBuffer else { return }
                encode(lastBuffer, pts: CMClockGetTime(CMClockGetHostTimeClock()), pushOut: true)
            }
        }
        let hostNow = CMClockGetTime(CMClockGetHostTimeClock())
        let ageMs = max(0, CMTimeGetSeconds(hostNow - pts) * 1000)
        let captureMs = Date().timeIntervalSince1970 * 1000 - ageMs
        var stamp = pts
        if lastPTS.isValid, stamp <= lastPTS { stamp = lastPTS + CMTime(value: 1, timescale: 1000) }
        lastPTS = stamp
        let status = encoder.encode(pixelBuffer, pts: stamp, captureMs: captureMs, forceKey: needKey)
        if status == noErr { needKey = false } else { writer.log("encode failed: \(status)") }
    }

    // MARK: Status and Skydive

    private func sendStatus(force: Bool) {
        let status = Status(
            view: .init(display: view.display, zoom: view.zoom.rawValue),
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
