import Foundation

signal(SIGPIPE, SIG_IGN)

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

// The bridge stops the helper with SIGTERM, a terminal with SIGINT or SIGHUP.
let signals = [SIGTERM, SIGINT, SIGHUP].map { number in
    signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
    source.setEventHandler { helper.shutdown(code: 128 + number) }
    source.resume()
    return source
}

Thread.detachNewThread {
    while let line = readLine(strippingNewline: true) {
        helper.handle(line: line)
    }
    helper.shutdown(code: 0)
}

dispatchMain()
