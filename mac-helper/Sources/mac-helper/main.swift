import ApplicationServices
import Foundation

signal(SIGPIPE, SIG_IGN)

// Two flags for setup. Neither captures anything.
// Reports the Accessibility permission without asking for it.
if CommandLine.arguments.contains("--check-accessibility") {
    print(AXIsProcessTrusted() ? "accessibility: granted" : "accessibility: not granted")
    exit(0)
}
// Asks macOS to show the Accessibility prompt for whoever launched the helper.
if CommandLine.arguments.contains("--request-accessibility") {
    let prompt = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    print(AXIsProcessTrustedWithOptions(prompt) ? "accessibility: granted" : "accessibility: not granted, prompt requested")
    exit(0)
}

// Only one helper per user may capture. A process that has called ScreenCaptureKit even once (the first call
// is SCShareableContent) interrupts the streams of every other helper when it exits, however it exits.
// So a second helper must leave before it creates `Helper`, and this check comes first.
let captureLock = CaptureLock.take()
if case .heldByAnother = captureLock {
    RecordWriter().log("another mac-helper is already capturing this Mac. This one exits.")
    exit(exitBusy)
}
if case .unavailable(let reason) = captureLock {
    RecordWriter().log("no guard against a second helper: \(reason)")
}

let helper = Helper()
helper.start()

// The bridge stops the helper with SIGTERM. A talk still open is closed before the helper leaves.
signal(SIGTERM, SIG_IGN)
let terminated = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
terminated.setEventHandler {
    Skydive.closeOpenTalk()
    exit(143)
}
terminated.resume()

Thread.detachNewThread {
    while let line = readLine(strippingNewline: true) {
        helper.handle(line: line)
    }
    helper.shutdown()
}

dispatchMain()
