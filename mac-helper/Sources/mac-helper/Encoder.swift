import CoreMedia
import Foundation
import VideoToolbox

/// H.264 encoder that emits one Annex B access unit per frame, SPS and PPS before each key frame.
final class Encoder {
    private var session: VTCompressionSession?
    private let emit: (_ key: Bool, _ captureMs: Double, _ view: FrameView, _ accessUnit: Data) -> Void

    /// What the encoder refused at setup, for the log.
    private(set) var problems: [String] = []

    // Not kVTVideoEncoderSpecification_EnableLowLatencyRateControl. Measured here at 350 kbps: it let the first
    // frame of a new picture run to 45 to 90 KB, against 17 to 39 KB without it, and then dropped every frame
    // for over a second to pay for it. A dropped frame of a screen that then stays still is never sent again.
    init?(bitrate: Int, emit: @escaping (Bool, Double, FrameView, Data) -> Void) {
        self.emit = emit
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
        if let session { VTCompressionSessionInvalidate(session) }
    }

    func setBitrate(_ bitrate: Int) {
        guard let session else { return }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrate as CFNumber)
        // Hard cap: bytes per one-second window, 20% above the average.
        let limit = [bitrate * 12 / 80, 1] as CFArray
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: limit)
    }

    func encode(_ pixelBuffer: CVPixelBuffer, pts: CMTime, captureMs: Double, view: FrameView, forceKey: Bool) -> OSStatus {
        guard let session else { return kVTInvalidSessionErr }
        let frameProperties = forceKey ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        let emit = self.emit
        return VTCompressionSessionEncodeFrame(
            session, imageBuffer: pixelBuffer, presentationTimeStamp: pts, duration: .invalid,
            frameProperties: frameProperties, infoFlagsOut: nil
        ) { status, _, sample in
            guard status == noErr, let sample, let unit = Encoder.annexB(sample) else { return }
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

        let total = CMBlockBufferGetDataLength(block)
        var avcc = Data(count: total)
        let copied = avcc.withUnsafeMutableBytes {
            CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: total, destination: $0.baseAddress!)
        }
        guard copied == kCMBlockBufferNoErr else { return nil }
        let prefix = Int(lengthSize)
        var offset = 0
        while offset + prefix <= total {
            var length = 0
            for i in 0..<prefix { length = (length << 8) | Int(avcc[offset + i]) }
            offset += prefix
            guard length > 0, offset + length <= total else { return nil }
            out.append(contentsOf: startCode)
            out.append(avcc.subdata(in: offset..<(offset + length)))
            offset += length
        }
        return (key, out)
    }
}
