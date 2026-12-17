import Accelerate
import CoreGraphics
import CoreVideo

/// Cuts a rectangle out of a captured display and scales it into the picture, aspect fit on black.
/// The capture never changes with the view, so a pan or a zoom costs one scale and no capture restart.
final class Cropper {
    private let pool: CVPixelBufferPool
    /// The last picture and what it was made from: a still picture is asked for again at every refine step.
    /// The encoder may still be reading it. A picture is never written to after it is made, and the pool
    /// hands a buffer out again only once nobody holds it.
    private var last: (source: CVPixelBuffer, crop: CGRect, picture: CVPixelBuffer)?

    init?() {
        let attributes: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            kCVPixelBufferWidthKey: Video.width,
            kCVPixelBufferHeightKey: Video.height,
            kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
        ]
        var created: CVPixelBufferPool?
        guard CVPixelBufferPoolCreate(nil, nil, attributes as CFDictionary, &created) == kCVReturnSuccess, let created else { return nil }
        pool = created
    }

    /// `crop` is in points of a display of `displaySize` points. The source holds that whole display.
    func picture(from source: CVPixelBuffer, crop: CGRect, displaySize: CGSize) -> CVPixelBuffer? {
        if let last, last.source === source, last.crop == crop { return last.picture }
        guard CVPixelBufferGetPlaneCount(source) == 2 else { return nil }
        let sourceWidth = CVPixelBufferGetWidth(source) & ~1, sourceHeight = CVPixelBufferGetHeight(source) & ~1
        let kx = CGFloat(sourceWidth) / displaySize.width, ky = CGFloat(sourceHeight) / displaySize.height
        let width = min(max(Int(ViewState.even(crop.width * kx)), 2), sourceWidth)
        let height = min(max(Int(ViewState.even(crop.height * ky)), 2), sourceHeight)
        let x = min(max(Int(ViewState.even(crop.minX * kx)), 0), sourceWidth - width)
        let y = min(max(Int(ViewState.even(crop.minY * ky)), 0), sourceHeight - height)
        let fit = Fit(crop.size)

        var created: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &created) == kCVReturnSuccess, let out = created else { return nil }
        CVPixelBufferLockBaseAddress(source, .readOnly)
        CVPixelBufferLockBaseAddress(out, [])
        defer {
            CVPixelBufferUnlockBaseAddress(out, [])
            CVPixelBufferUnlockBaseAddress(source, .readOnly)
        }
        guard let fromLuma = CVPixelBufferGetBaseAddressOfPlane(source, 0), let fromChroma = CVPixelBufferGetBaseAddressOfPlane(source, 1),
              let toLuma = CVPixelBufferGetBaseAddressOfPlane(out, 0), let toChroma = CVPixelBufferGetBaseAddressOfPlane(out, 1) else { return nil }
        let fromLumaRow = CVPixelBufferGetBytesPerRowOfPlane(source, 0), fromChromaRow = CVPixelBufferGetBytesPerRowOfPlane(source, 1)
        let toLumaRow = CVPixelBufferGetBytesPerRowOfPlane(out, 0), toChromaRow = CVPixelBufferGetBytesPerRowOfPlane(out, 1)

        if fit.width < Video.width || fit.height < Video.height {
            // Black in video range.
            memset(toLuma, 16, toLumaRow * Video.height)
            memset(toChroma, 128, toChromaRow * Video.height / 2)
        }
        var luma = vImage_Buffer(data: fromLuma + y * fromLumaRow + x, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: fromLumaRow)
        var lumaOut = vImage_Buffer(data: toLuma + fit.y * toLumaRow + fit.x, height: vImagePixelCount(fit.height), width: vImagePixelCount(fit.width), rowBytes: toLumaRow)
        var chroma = vImage_Buffer(data: fromChroma + y / 2 * fromChromaRow + x, height: vImagePixelCount(height / 2), width: vImagePixelCount(width / 2), rowBytes: fromChromaRow)
        var chromaOut = vImage_Buffer(data: toChroma + fit.y / 2 * toChromaRow + fit.x, height: vImagePixelCount(fit.height / 2), width: vImagePixelCount(fit.width / 2), rowBytes: toChromaRow)
        guard vImageScale_Planar8(&luma, &lumaOut, nil, vImage_Flags(kvImageHighQualityResampling)) == kvImageNoError,
              vImageScale_CbCr8(&chroma, &chromaOut, nil, vImage_Flags(kvImageHighQualityResampling)) == kvImageNoError else { return nil }
        CVBufferPropagateAttachments(source, out)
        last = (source, crop, out)
        return out
    }
}
