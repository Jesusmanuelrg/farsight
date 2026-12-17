import CoreMedia
import Foundation
import VideoToolbox

/// H.264 encoder that emits one Annex B access unit per frame, SPS and PPS before each key frame.
final class Encoder {
    private let session: VTCompressionSession
    private let emit: (_ key: Bool, _ captureMs: Double, _ view: FrameView, _ accessUnit: Data) -> Void
    private let lost: (Encoder, _ status: OSStatus, _ key: Bool) -> Void

    /// What the encoder refused at setup, for the log.
    private(set) var problems: [String] = []

    /// Every frame that `encode` accepts ends in one call, on a thread of VideoToolbox: `emit` with the frame,
    /// or `lost` when there is none, with why. A `status` of noErr there is a frame the encoder dropped.
    ///
    /// Not kVTVideoEncoderSpecification_EnableLowLatencyRateControl. Measured here at 350 kbps: it let the first
    /// frame of a new picture run to 45 to 90 KB, against 17 to 39 KB without it, and then dropped every frame
    /// for over a second to pay for it. A dropped frame of a screen that then stays still is never sent again.
    init?(bitrate: Int, emit: @escaping (Bool, Double, FrameView, Data) -> Void, lost: @escaping (Encoder, OSStatus, Bool) -> Void) {
        self.emit = emit
        self.lost = lost
        var created: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: nil, width: Int32(Video.width), height: Int32(Video.height),
            codecType: kCMVideoCodecType_H264, encoderSpecification: nil, imageBufferAttributes: nil,
            compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &created)
        guard status == noErr, let session = created else { return nil }
        self.session = session
        let properties: [CFString: Any] = [
            kVTCompressionPropertyKey_RealTime: true,
            kVTCompressionPropertyKey_ProfileLevel: kVTProfileLevel_H264_Baseline_3_1,
            kVTCompressionPropertyKey_AllowFrameReordering: false,
            kVTCompressionPropertyKey_MaxKeyFrameInterval: Int32.max,
            kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: 0,
            kVTCompressionPropertyKey_ExpectedFrameRate: Video.fps,
            kVTCompressionPropertyKey_ColorPrimaries: kCVImageBufferColorPrimaries_ITU_R_709_2,
            kVTCompressionPropertyKey_TransferFunction: kCVImageBufferTransferFunction_ITU_R_709_2,
            kVTCompressionPropertyKey_YCbCrMatrix: kCVImageBufferYCbCrMatrix_ITU_R_709_2,
        ]
        for (key, value) in properties {
            let status = VTSessionSetProperty(session, key: key, value: value as CFTypeRef)
            if status != noErr { problems.append("the encoder refused \(key): \(status)") }
        }
        setBitrate(bitrate)
        VTCompressionSessionPrepareToEncodeFrames(session)
    }

    deinit {
        VTCompressionSessionInvalidate(session)
    }

    func setBitrate(_ bitrate: Int) {
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrate as CFNumber)
        // Hard cap: bytes per one-second window, 20% above the average. A second, shorter window (12 KB per
        // quarter second) halved the first frame of a new picture, and small text was readable later for it.
        let limit = [bitrate * 12 / 80, 1] as CFArray
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: limit)
    }

    /// A status other than noErr: the frame was not accepted, and neither `emit` nor `lost` is called for it.
    func encode(_ pixelBuffer: CVPixelBuffer, pts: CMTime, captureMs: Double, view: FrameView, forceKey: Bool) -> OSStatus {
        let frameProperties = forceKey ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        return VTCompressionSessionEncodeFrame(
            session, imageBuffer: pixelBuffer, presentationTimeStamp: pts, duration: .invalid,
            frameProperties: frameProperties, infoFlagsOut: nil
        ) { [self] status, flags, sample in
            guard status == noErr, !flags.contains(.frameDropped), let sample, let unit = Encoder.annexB(sample) else {
                return lost(self, status, forceKey)
            }
            emit(unit.key, captureMs, view, unit.data)
        }
    }

    private static let startCode: [UInt8] = [0, 0, 0, 1]

    private static func annexB(_ sample: CMSampleBuffer) -> (key: Bool, data: Data)? {
        guard let format = CMSampleBufferGetFormatDescription(sample),
              let block = CMSampleBufferGetDataBuffer(sample) else { return nil }
        var notSync = false
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]],
           let first = attachments.first {
            notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool ?? false
        }
        let key = !notSync

        var parameterSetCount = 0
        var lengthSize: Int32 = 4
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil,
            parameterSetCountOut: &parameterSetCount, nalUnitHeaderLengthOut: &lengthSize)

        var out = Data(capacity: CMBlockBufferGetDataLength(block) + 64)
        if key {
            for index in 0..<parameterSetCount {
                var pointer: UnsafePointer<UInt8>?
                var size = 0
                let status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    format, parameterSetIndex: index, parameterSetPointerOut: &pointer, parameterSetSizeOut: &size,
                    parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
                guard status == noErr, let pointer else { return nil }
                let parameterSet = Data(bytes: pointer, count: size)
                out.append(contentsOf: startCode)
                out.append(SPS.withoutOutputDelay(parameterSet) ?? parameterSet)
            }
        }

        // The block holds NAL units, each after its length. Annex B wants a start code there, which is as long.
        guard lengthSize == 4 else { return nil }
        let total = CMBlockBufferGetDataLength(block), start = out.count
        out.count += total
        let converted = out.withUnsafeMutableBytes { raw -> Bool in
            let units = raw.baseAddress! + start
            guard CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: total, destination: units) == kCMBlockBufferNoErr else { return false }
            var offset = 0
            while offset + 4 <= total {
                let length = Int(UInt32(bigEndian: units.loadUnaligned(fromByteOffset: offset, as: UInt32.self)))
                guard length > 0, offset + 4 + length <= total else { return false }
                (units + offset).copyMemory(from: startCode, byteCount: 4)
                offset += 4 + length
            }
            return true
        }
        return converted ? (key, out) : nil
    }
}
