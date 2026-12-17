import CoreAudio
import Foundation

/// Points the Mac's default input at the virtual microphone while the wearer talks, and puts it back after.
/// The previous input is kept in a file for as long as a talk is open, so the file also says "a talk is open".
/// A helper that died mid-talk is cleaned up by the next one.
enum MicRoute {
    static let virtualMicName = ProcessInfo.processInfo.environment["VOICE_DEVICE"] ?? "BlackHole 2ch"
    private static let previousFile = URL(fileURLWithPath: userTemporaryDirectory ?? NSTemporaryDirectory()).appendingPathComponent("mac-helper-previous-input")
    private static let system = AudioObjectID(kAudioObjectSystemObject)

    private static func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    }

    private static func string(_ device: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> String? {
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var addr = address(selector)
        guard AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &value) == noErr else { return nil }
        return value?.takeRetainedValue() as String?
    }

    private static func devices() -> [AudioDeviceID] {
        var addr = address(kAudioHardwarePropertyDevices)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &addr, 0, nil, &size) == noErr else { return [] }
        var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(system, &addr, 0, nil, &size, &ids) == noErr else { return [] }
        return ids
    }

    private static func defaultInput() -> AudioDeviceID? {
        var id = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var addr = address(kAudioHardwarePropertyDefaultInputDevice)
        return AudioObjectGetPropertyData(system, &addr, 0, nil, &size, &id) == noErr ? id : nil
    }

    private static func setDefaultInput(_ device: AudioDeviceID) -> Bool {
        var id = device
        var addr = address(kAudioHardwarePropertyDefaultInputDevice)
        return AudioObjectSetPropertyData(system, &addr, 0, nil, UInt32(MemoryLayout<AudioDeviceID>.size), &id) == noErr
    }

    /// The Mac's own microphone, for when the input to go back to is unplugged or was never known.
    private static func builtInInput() -> AudioDeviceID? {
        devices().first { device in
            var transport: UInt32 = 0
            var size = UInt32(MemoryLayout<UInt32>.size)
            var type = address(kAudioDevicePropertyTransportType)
            guard AudioObjectGetPropertyData(device, &type, 0, nil, &size, &transport) == noErr, transport == kAudioDeviceTransportTypeBuiltIn else { return false }
            var streams = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
            var streamBytes: UInt32 = 0
            return AudioObjectGetPropertyDataSize(device, &streams, 0, nil, &streamBytes) == noErr && streamBytes > 0
        }
    }

    static var talkOpen: Bool { FileManager.default.fileExists(atPath: previousFile.path) }

    /// Returns nil when the virtual microphone is the input afterwards, else why not.
    static func engage() -> String? {
        guard let target = devices().first(where: { string($0, kAudioObjectPropertyName) == virtualMicName }) else {
            return "no audio device named \(virtualMicName)"
        }
        guard let current = defaultInput() else { return "cannot read the Mac's input device" }
        // Already there with a talk open: the file still names the input to go back to.
        if current == target, talkOpen { return nil }
        // The virtual microphone is never an input to go back to: nobody can speak into it.
        guard let uid = string(current == target ? builtInInput() ?? current : current, kAudioDevicePropertyDeviceUID),
              (try? uid.write(to: previousFile, atomically: true, encoding: .utf8)) != nil else {
            return "cannot remember the current input, so it was left alone"
        }
        return current == target || setDefaultInput(target) ? nil : "could not switch the input to \(virtualMicName)"
    }

    /// Puts back the input that `engage` replaced. Does nothing when there is nothing to put back.
    /// Returns a note when the previous input could not be restored.
    @discardableResult
    static func release() -> String? {
        guard let uid = try? String(contentsOf: previousFile, encoding: .utf8) else { return nil }
        try? FileManager.default.removeItem(at: previousFile)
        guard let previous = devices().first(where: { string($0, kAudioDevicePropertyDeviceUID) == uid }) ?? builtInInput() else {
            return "the previous input device is gone, so the input stays on \(virtualMicName)"
        }
        return setDefaultInput(previous) ? nil : "could not switch the input back"
    }
}
