import Foundation

/// VideoToolbox writes a sequence parameter set that does not say how many frames a decoder may hold back.
/// A decoder that follows the standard then waits for a full picture buffer, 12 frames at this size, before
/// it shows the first one. The bitstream restriction fields say "show each frame as it is decoded".
enum SPS {
    static let nalType: UInt8 = 7

    /// The same parameter set with the restriction added. nil when it already has one or is not understood,
    /// in which case the caller sends the original.
    static func withoutOutputDelay(_ nal: Data) -> Data? {
        guard let header = nal.first, header & 0x1F == nalType else { return nil }
        var bits = Bits(unescaped(nal.dropFirst()))
        guard let fields = try? Fields(reading: &bits) else { return nil }

        // Everything before the flag stays. The flag, and the absent VUI before it, are the last fields.
        var out = Array(bits.all[..<fields.rewriteFrom])
        if !fields.hasVUI {
            out += [true] // vui_parameters_present_flag
            out += [Bool](repeating: false, count: 8) // aspect ratio, overscan, video signal, chroma location, timing, two HRDs, picture structure
        }
        out += [true] // bitstream_restriction_flag
        out += [true] // motion_vectors_over_pic_boundaries_flag
        out += expGolomb(0) + expGolomb(0) // max_bytes_per_pic_denom, max_bits_per_mb_denom: no limit
        out += expGolomb(16) + expGolomb(16) // log2_max_mv_length, horizontal and vertical: the default
        out += expGolomb(0) // max_num_reorder_frames
        out += expGolomb(max(fields.maxRefFrames, 1)) // max_dec_frame_buffering
        out += [true] // stop bit
        while out.count % 8 != 0 { out.append(false) }

        var bytes = [UInt8](repeating: 0, count: out.count / 8)
        for (index, bit) in out.enumerated() where bit { bytes[index / 8] |= 0x80 >> UInt8(index % 8) }
        return Data([header]) + escaped(bytes)
    }

    private struct Malformed: Error {}

    private struct Fields {
        var maxRefFrames = 0
        var hasVUI = false
        var rewriteFrom = 0 // bit index of vui_parameters_present_flag without a VUI, else of bitstream_restriction_flag

        init(reading bits: inout Bits) throws {
            let profile = try bits.read(8)
            _ = try bits.read(16) // constraint flags, level
            _ = try bits.unsigned() // id
            if [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].contains(profile) {
                if try bits.unsigned() == 3 { _ = try bits.read(1) } // chroma format, separate colour planes
                _ = try bits.unsigned() // luma bit depth
                _ = try bits.unsigned() // chroma bit depth
                _ = try bits.read(1) // transform bypass
                if try bits.read(1) == 1 { throw Malformed() } // scaling lists: VideoToolbox does not write them
            }
            _ = try bits.unsigned() // log2_max_frame_num
            let orderType = try bits.unsigned()
            if orderType == 0 {
                _ = try bits.unsigned()
            } else if orderType == 1 {
                _ = try bits.read(1)
                _ = try bits.unsigned() // signed, same length
                _ = try bits.unsigned()
                for _ in 0..<(try bits.unsigned()) { _ = try bits.unsigned() }
            }
            maxRefFrames = try bits.unsigned()
            _ = try bits.read(1) // gaps in frame numbers
            _ = try bits.unsigned() // width
            _ = try bits.unsigned() // height
            if try bits.read(1) == 0 { _ = try bits.read(1) } // frames only, else field coding
            _ = try bits.read(1) // direct 8x8 inference
            if try bits.read(1) == 1 { for _ in 0..<4 { _ = try bits.unsigned() } } // cropping
            rewriteFrom = bits.position
            hasVUI = try bits.read(1) == 1
            guard hasVUI else { return }

            if try bits.read(1) == 1, try bits.read(8) == 255 { _ = try bits.read(32) } // aspect ratio
            if try bits.read(1) == 1 { _ = try bits.read(1) } // overscan
            if try bits.read(1) == 1 { // video signal
                _ = try bits.read(4)
                if try bits.read(1) == 1 { _ = try bits.read(24) }
            }
            if try bits.read(1) == 1 { // chroma location
                _ = try bits.unsigned()
                _ = try bits.unsigned()
            }
            if try bits.read(1) == 1 { // timing
                _ = try bits.read(32)
                _ = try bits.read(32)
                _ = try bits.read(1)
            }
            let nalHRD = try bits.read(1) == 1
            if nalHRD { try Fields.skipHRD(&bits) }
            let vclHRD = try bits.read(1) == 1
            if vclHRD { try Fields.skipHRD(&bits) }
            if nalHRD || vclHRD { _ = try bits.read(1) }
            _ = try bits.read(1) // picture structure
            rewriteFrom = bits.position
            if try bits.read(1) == 1 { throw Malformed() } // already restricted: leave it alone
        }

        private static func skipHRD(_ bits: inout Bits) throws {
            let count = try bits.unsigned() + 1
            _ = try bits.read(8)
            for _ in 0..<count {
                _ = try bits.unsigned()
                _ = try bits.unsigned()
                _ = try bits.read(1)
            }
            _ = try bits.read(20)
        }
    }

    private struct Bits {
        let all: [Bool]
        var position = 0

        init(_ bytes: [UInt8]) {
            all = bytes.flatMap { byte in (0..<8).map { byte & (0x80 >> UInt8($0)) != 0 } }
        }

        mutating func read(_ count: Int) throws -> Int {
            guard position + count <= all.count else { throw Malformed() }
            defer { position += count }
            return all[position..<(position + count)].reduce(0) { ($0 << 1) | ($1 ? 1 : 0) }
        }

        /// One Exp-Golomb number. A signed one has the same length, which is all skipping needs.
        mutating func unsigned() throws -> Int {
            var zeros = 0
            while try read(1) == 0 {
                zeros += 1
                guard zeros < 32 else { throw Malformed() }
            }
            return (1 << zeros) - 1 + (try read(zeros))
        }
    }

    private static func expGolomb(_ value: Int) -> [Bool] {
        let code = value + 1
        let length = Int.bitWidth - code.leadingZeroBitCount
        return [Bool](repeating: false, count: length - 1) + (0..<length).reversed().map { code >> $0 & 1 == 1 }
    }

    /// Inside a NAL unit, 00 00 03 stands for 00 00, so that a start code never appears in the payload.
    private static func unescaped(_ payload: Data) -> [UInt8] {
        var out: [UInt8] = []
        var zeros = 0
        for byte in payload {
            if zeros >= 2, byte == 3 {
                zeros = 0
                continue
            }
            zeros = byte == 0 ? zeros + 1 : 0
            out.append(byte)
        }
        return out
    }

    private static func escaped(_ payload: [UInt8]) -> Data {
        var out = Data(capacity: payload.count + 4)
        var zeros = 0
        for byte in payload {
            if zeros >= 2, byte <= 3 {
                out.append(3)
                zeros = 0
            }
            zeros = byte == 0 ? zeros + 1 : 0
            out.append(byte)
        }
        return out
    }
}
