import CoreGraphics

struct Display: Equatable {
    let id: CGDirectDisplayID
    let bounds: CGRect // global points, origin at the top left of the main display

    /// What a crop may cover. Whole even points, so that a crop starts on a chroma sample at every pixel scale.
    var size: CGSize {
        CGSize(width: ViewState.even(bounds.width, down: true), height: ViewState.even(bounds.height, down: true))
    }

    /// A global point in points of this display, nil when it is on another one.
    func local(_ point: CGPoint) -> CGPoint? {
        bounds.contains(point) ? CGPoint(x: point.x - bounds.minX, y: point.y - bounds.minY) : nil
    }
}

/// Zoom in protocol.ts: the coarse label of a view that the status carries.
enum Zoom: String, Encodable {
    case wide, normal, close

    /// The side a view asked for by name gets. Sides at or under that of `close` show one display pixel
    /// or less per picture pixel.
    var side: CGFloat {
        switch self {
        case .wide: return .greatestFiniteMagnitude
        case .normal: return 600
        case .close: return 300
        }
    }
}

/// The one piece of view state. `crop` is in points, local to the display. It is the square of some side around
/// some point, cut to the display: at the largest side it is the whole display. The same arithmetic is in
/// shared/view.ts, where the glasses use it to move the picture before the Mac answers.
/// `display` is an index into the list the view was made for: `make` holds it inside.
struct ViewState: Equatable {
    var display: Int
    var crop: CGRect

    static let minSide: CGFloat = 150
    /// One zoom.in or zoom.out. Two of them halve or double the side.
    static let step: CGFloat = 2.0.squareRoot()
    static let deadZone: CGFloat = 0.15

    var side: CGFloat { max(crop.width, crop.height) }

    func zoom(displays: [Display]) -> Zoom {
        let size = displays[display].size
        if crop.width >= size.width && crop.height >= size.height { return .wide }
        return side <= Zoom.close.side ? .close : .normal
    }

    /// A view of that side. It centers on the cursor when the cursor is on the display,
    /// else on the previous crop's center (same display) or the display center.
    static func make(display: Int, side: CGFloat, displays: [Display], cursor: CGPoint, previous: ViewState?) -> ViewState {
        let index = min(max(display, 0), displays.count - 1)
        let size = displays[index].size
        var center = CGPoint(x: size.width / 2, y: size.height / 2)
        if let local = displays[index].local(cursor) {
            center = local
        } else if let previous, previous.display == index {
            center = CGPoint(x: previous.crop.midX, y: previous.crop.midY)
        }
        let extent = ViewState.extent(side: side, in: size)
        let crop = CGRect(x: center.x - extent.width / 2, y: center.y - extent.height / 2, width: extent.width, height: extent.height)
        return ViewState(display: index, crop: clamp(crop, to: size))
    }

    /// Closer for a factor above one, farther below. The point under the cursor stays where it is in the picture
    /// when the cursor is in the crop, else the center does.
    func zoomed(by factor: CGFloat, cursor: CGPoint, displays: [Display]) -> ViewState {
        guard factor > 0 else { return self }
        let size = displays[display].size
        // Whole points, as the cursor travels in the frame view: the glasses must land on the same crop.
        let local = displays[display].local(cursor).map { CGPoint(x: $0.x.rounded(.down), y: $0.y.rounded(.down)) }
        let focus = local.flatMap { crop.contains($0) ? $0 : nil } ?? CGPoint(x: crop.midX, y: crop.midY)
        let extent = ViewState.extent(side: side / factor, in: size)
        let next = CGRect(
            x: focus.x - (focus.x - crop.minX) * extent.width / crop.width,
            y: focus.y - (focus.y - crop.minY) * extent.height / crop.height,
            width: extent.width, height: extent.height)
        var state = self
        state.crop = ViewState.clamp(next, to: size)
        return state
    }

    /// Moves the crop only when the cursor is inside the dead-zone margin of an edge.
    func following(cursor: CGPoint, displays: [Display]) -> ViewState {
        guard let p = displays[display].local(cursor) else { return self }
        let margin = min(crop.width, crop.height) * ViewState.deadZone
        var next = crop
        if p.x < crop.minX + margin { next.origin.x = p.x - margin }
        if p.x > crop.maxX - margin { next.origin.x = p.x + margin - crop.width }
        if p.y < crop.minY + margin { next.origin.y = p.y - margin }
        if p.y > crop.maxY - margin { next.origin.y = p.y + margin - crop.height }
        var state = self
        state.crop = ViewState.clamp(next, to: displays[display].size)
        return state
    }

    /// Moves the crop by a fraction of its own size, for a drag on the glasses.
    func panned(dx: CGFloat, dy: CGFloat, displays: [Display]) -> ViewState {
        var state = self
        state.crop.origin.x += dx * crop.width
        state.crop.origin.y += dy * crop.height
        state.crop = ViewState.clamp(state.crop, to: displays[display].size)
        return state
    }

    static func even(_ value: CGFloat, down: Bool = false) -> CGFloat {
        2 * (down ? (value / 2).rounded(.down) : (value / 2).rounded())
    }

    private static func extent(side: CGFloat, in size: CGSize) -> CGSize {
        let wanted = even(min(max(side, minSide), max(size.width, size.height)))
        return CGSize(width: min(wanted, size.width), height: min(wanted, size.height))
    }

    private static func clamp(_ rect: CGRect, to size: CGSize) -> CGRect {
        var r = rect
        r.origin.x = min(max(even(r.origin.x), 0), size.width - r.width)
        r.origin.y = min(max(even(r.origin.y), 0), size.height - r.height)
        return r
    }
}

/// Where a crop lands in the picture: aspect fit, centered, on even pixels. `fit` in shared/view.ts.
struct Fit {
    let x: Int, y: Int, width: Int, height: Int

    init(_ size: CGSize) {
        let scale = min(CGFloat(Video.width) / size.width, CGFloat(Video.height) / size.height)
        width = min(Video.width, 2 * Int((size.width * scale / 2).rounded()))
        height = min(Video.height, 2 * Int((size.height * scale / 2).rounded()))
        x = 2 * ((Video.width - width) / 4)
        y = 2 * ((Video.height - height) / 4)
    }
}
