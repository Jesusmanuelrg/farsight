import CoreGraphics
import Foundation

enum ViewStep: String {
    case displayNext = "display.next"
    case displayPrev = "display.prev"
    case zoomIn = "zoom.in"
    case zoomOut = "zoom.out"
}

/// One line of stdin. HelperCommand in protocol.ts.
enum Command {
    case step(ViewStep)
    case view(display: Int, side: CGFloat)
    case zoom(by: Double)
    case pan(dx: Double, dy: Double)
    case keyframe
    case bitrate(Int)
    case skydive(Skydive.Action)

    init?(line: String) {
        guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { return nil }
        if let step = (object["step"] as? String).flatMap(ViewStep.init(rawValue:)) {
            self = .step(step)
        } else if let view = object["view"] as? [String: Any], let display = view["display"] as? Int,
                  let side = (view["zoom"] as? String).flatMap(ViewState.side(named:)) {
            self = .view(display: display, side: side)
        } else if let factor = (object["zoom"] as? NSNumber)?.doubleValue, factor > 0 {
            self = .zoom(by: factor)
        } else if let pan = object["pan"] as? [String: Any],
                  let dx = (pan["dx"] as? NSNumber)?.doubleValue, let dy = (pan["dy"] as? NSNumber)?.doubleValue {
            self = .pan(dx: dx, dy: dy)
        } else if object["keyframe"] as? Bool == true {
            self = .keyframe
        } else if let bitrate = object["bitrate"] as? NSNumber {
            self = .bitrate(bitrate.intValue)
        } else if let action = (object["skydive"] as? String).flatMap(Skydive.Action.init(rawValue:)) {
            self = .skydive(action)
        } else {
            return nil
        }
    }
}

/// HelperStatus in protocol.ts.
struct Status: Encodable, Equatable {
    struct View: Encodable, Equatable {
        let display: Int
        let zoom: String
    }

    struct Size: Encodable, Equatable {
        let width: Int
        let height: Int
    }

    let view: View
    let displaySize: Size
    let displayCount: Int
    let screenCapture: Bool
    let accessibility: Bool
    let skydive: String
}
