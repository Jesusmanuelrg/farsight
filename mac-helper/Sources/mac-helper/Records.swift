import CoreGraphics
import Foundation

// Mirrors shared/protocol.ts. Stdout carries records only: u32 bodyLength | u8 type | body.
enum Video {
    static let width = 600
    static let height = 600
    static let fps = 30
    static let bitrate = 350_000
}

/// What one frame shows: the crop in points of its display, and the cursor when it is on that display.
struct FrameView {
    static let noCursor: UInt16 = 0xFFFF // NO_CURSOR in protocol.ts
    let crop: CGRect
    let cursor: CGPoint?
}

/// HELPER_EXIT_BUSY in protocol.ts.
let exitBusy: Int32 = 75

enum RecordType: UInt8 {
    case video = 1
    case status = 2
    case log = 3
}

final class RecordWriter {
    private let lock = NSLock()
    /// Called when stdout can no longer be written. Set before a second thread writes.
    var readerGone: () -> Void = { exit(0) }

    func video(key: Bool, captureMs: Double, view: FrameView, accessUnit: Data) {
        var head = Data(capacity: 21)
        head.append(key ? 1 : 0)
        withUnsafeBytes(of: captureMs.bitPattern.littleEndian) { head.append(contentsOf: $0) }
        let cursor = view.cursor.map { [$0.x, $0.y] } ?? [CGFloat(FrameView.noCursor), CGFloat(FrameView.noCursor)]
        for value in [view.crop.minX, view.crop.minY, view.crop.width, view.crop.height] + cursor {
            withUnsafeBytes(of: UInt16(min(max(value.rounded(.down), 0), CGFloat(FrameView.noCursor))).littleEndian) { head.append(contentsOf: $0) }
        }
        write(.video, head, accessUnit)
    }

    func status(_ status: Status) {
        guard let body = try? JSONEncoder().encode(status) else { return }
        write(.status, body)
    }

    func log(_ text: String) {
        write(.log, Data(text.utf8))
    }

    /// `tail` is written as it is, after the rest: an access unit is never copied into a record.
    private func write(_ type: RecordType, _ body: Data, _ tail: Data = Data()) {
        var record = Data(capacity: 5 + body.count)
        withUnsafeBytes(of: UInt32(body.count + tail.count).littleEndian) { record.append(contentsOf: $0) }
        record.append(type.rawValue)
        record.append(body)
        lock.lock()
        defer { lock.unlock() }
        for part in [record, tail] {
            let written = part.withUnsafeBytes { raw in
                var offset = 0
                while offset < raw.count {
                    let n = Darwin.write(STDOUT_FILENO, raw.baseAddress! + offset, raw.count - offset)
                    if n > 0 {
                        offset += n
                    } else if errno != EINTR && errno != EAGAIN {
                        return false
                    }
                }
                return true
            }
            if !written { return readerGone() }
        }
    }
}
