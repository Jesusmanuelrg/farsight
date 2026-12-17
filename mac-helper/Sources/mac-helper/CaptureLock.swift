import Foundation

/// An advisory lock on a file in the per-user temporary directory. The kernel drops it when the process
/// ends, by exit, crash or SIGKILL, so there is never a stale lock to clean up.
enum CaptureLock {
    case held(Int32) // the open file descriptor, kept for the life of the process
    case heldByAnother
    case unavailable(String)

    static func take() -> CaptureLock {
        guard let directory = userTemporaryDirectory else { return .unavailable("no per-user temporary directory") }
        let path = directory + "mac-helper.capture.lock"
        let fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return .unavailable("cannot open \(path): \(String(cString: strerror(errno)))") }
        if flock(fd, LOCK_EX | LOCK_NB) == 0 { return .held(fd) }
        let reason = errno
        close(fd)
        if reason == EWOULDBLOCK { return .heldByAnother }
        return .unavailable("cannot lock \(path): \(String(cString: strerror(reason)))")
    }
}

/// The per-user temporary directory, with a trailing slash. Not TMPDIR: two helpers started with different
/// environments must agree on where the lock and the open-talk note are.
let userTemporaryDirectory: String? = {
    var buffer = [CChar](repeating: 0, count: Int(PATH_MAX))
    return confstr(_CS_DARWIN_USER_TEMP_DIR, &buffer, buffer.count) > 0 ? String(cString: buffer) : nil
}()
