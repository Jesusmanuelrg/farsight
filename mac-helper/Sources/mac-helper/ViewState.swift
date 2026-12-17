import CoreGraphics

enum Zoom: String, CaseIterable {
    case wide, normal, close // from farthest to closest

    /// One step closer (+1) or farther (-1), stopping at both ends.
    func stepped(_ by: Int) -> Zoom {
        let all = Zoom.allCases
        return all[min(max(all.firstIndex(of: self)! + by, 0), all.count - 1)]
    }

    /// Side of the square crop in points. nil means the whole display.
    var cropSide: CGFloat? {
        switch self {
        case .wide: return nil
        case .normal: return 600
        case .close: return 300
        }
    }
}

struct Display: Equatable {
    let id: CGDirectDisplayID
    let bounds: CGRect // global points, origin at the top left of the main display
}

/// The one piece of view state. `crop` is in points, local to the display.
struct ViewState: Equatable {
    var display: Int
    var zoom: Zoom
    var crop: CGRect

    static let deadZone: CGFloat = 0.15

    /// A new view. The crop centers on the cursor when it is on the target display,
    /// else on the previous crop's center (same display) or the display center.
    static func make(display: Int, zoom: Zoom, displays: [Display], cursor: CGPoint, previous: ViewState?) -> ViewState {
        let index = min(max(display, 0), displays.count - 1)
        let size = displays[index].bounds.size
        guard let wanted = zoom.cropSide else {
            return ViewState(display: index, zoom: zoom, crop: CGRect(origin: .zero, size: size))
        }
        let side = min(wanted, size.width, size.height)
        let bounds = displays[index].bounds
        var center = CGPoint(x: size.width / 2, y: size.height / 2)
        if bounds.contains(cursor) {
            center = CGPoint(x: cursor.x - bounds.minX, y: cursor.y - bounds.minY)
        } else if let previous, previous.display == index {
            center = CGPoint(x: previous.crop.midX, y: previous.crop.midY)
        }
        let crop = CGRect(x: center.x - side / 2, y: center.y - side / 2, width: side, height: side)
        return ViewState(display: index, zoom: zoom, crop: clamp(crop, to: size))
    }

    /// Moves the crop only when the cursor is inside the dead-zone margin of an edge.
    func following(cursor: CGPoint, displays: [Display]) -> ViewState {
        guard zoom != .wide, displays.indices.contains(display) else { return self }
        let bounds = displays[display].bounds
        guard bounds.contains(cursor) else { return self }
        let p = CGPoint(x: cursor.x - bounds.minX, y: cursor.y - bounds.minY)
        let margin = crop.width * ViewState.deadZone
        var next = crop
        if p.x < crop.minX + margin { next.origin.x = p.x - margin }
        if p.x > crop.maxX - margin { next.origin.x = p.x + margin - crop.width }
        if p.y < crop.minY + margin { next.origin.y = p.y - margin }
        if p.y > crop.maxY - margin { next.origin.y = p.y + margin - crop.height }
        var state = self
        state.crop = ViewState.clamp(next, to: bounds.size)
        return state
    }

    /// Moves the crop by a fraction of its own size, for a drag on the glasses. The whole display has nowhere to go.
    func panned(dx: CGFloat, dy: CGFloat, displays: [Display]) -> ViewState {
        guard zoom != .wide, displays.indices.contains(display) else { return self }
        var state = self
        state.crop.origin.x += dx * crop.width
        state.crop.origin.y += dy * crop.height
        state.crop = ViewState.clamp(state.crop, to: displays[display].bounds.size)
        return state
    }

    private static func clamp(_ rect: CGRect, to size: CGSize) -> CGRect {
        var r = rect
        r.origin.x = min(max(r.origin.x.rounded(), 0), size.width - r.width)
        r.origin.y = min(max(r.origin.y.rounded(), 0), size.height - r.height)
        return r
    }

    /// Where the source lands in the 600x600 output: aspect fit, centered.
    var destinationRect: CGRect {
        let w = CGFloat(Video.width), h = CGFloat(Video.height)
        let scale = min(w / crop.width, h / crop.height)
        let dw = (crop.width * scale).rounded(), dh = (crop.height * scale).rounded()
        return CGRect(x: ((w - dw) / 2).rounded(), y: ((h - dh) / 2).rounded(), width: dw, height: dh)
    }
}
