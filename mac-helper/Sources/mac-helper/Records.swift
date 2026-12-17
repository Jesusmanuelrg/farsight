import Foundation

// Mirrors app/shared/protocol.ts. Stdout carries records only: u32 bodyLength | u8 type | body.
enum Video {
    static let width = 600
    static let height = 600
    static let fps = 30
    static let bitrate = 350_000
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

    func video(key: Bool, captureMs: Double, accessUnit: Data) {
        var body = Data(capacity: 9 + accessUnit.count)
        body.append(key ? 1 : 0)
        withUnsafeBytes(of: captureMs.bitPattern.littleEndian) { body.append(contentsOf: $0) }
        body.append(accessUnit)
        write(.video, body)
    }

    func status(_ status: Status) {
        guard let body = try? JSONEncoder().encode(status) else { return }
        write(.status, body)
    }

    func log(_ text: String) {
        FileHandle.standardError.write(Data(("mac-helper: " + text + "\n").utf8))
        write(.log, Data(text.utf8))
    }

    private func write(_ type: RecordType, _ body: Data) {
        var record = Data(capacity: 5 + body.count)
        withUnsafeBytes(of: UInt32(body.count).littleEndian) { record.append(contentsOf: $0) }
        record.append(type.rawValue)
        record.append(body)
        lock.lock()
        defer { lock.unlock() }
        record.withUnsafeBytes { raw in
            var offset = 0
            while offset < raw.count {
                let n = Darwin.write(STDOUT_FILENO, raw.baseAddress! + offset, raw.count - offset)
                if n > 0 {
                    offset += n
                } else if errno != EINTR && errno != EAGAIN {
                    exit(0) // the reader is gone
                }
            }
        }
    }
}
