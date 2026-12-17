// A still page of small text for check/sharp.ts: a borderless window that takes no focus and never redraws.
// Usage: swift check/page.swift <left> <top> <side>   Points from the top left of the main display. Runs until killed.
import AppKit

let numbers = CommandLine.arguments.dropFirst().compactMap { Double($0) }
guard numbers.count == 3, let screen = NSScreen.screens.first else { exit(2) }
let (left, top, side) = (numbers[0], numbers[1], numbers[2])

final class Page: NSView {
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        let font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        for line in 0..<Int(bounds.height / 14) {
            let text = "\(line) The quick brown fox jumps over the lazy dog. if (x[\(line)] >= 0x\(String(line &* 2654435761, radix: 16))) return;"
            text.draw(at: NSPoint(x: 6, y: Double(line) * 14), withAttributes: [.font: font, .foregroundColor: NSColor.black])
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let frame = NSRect(x: left, y: screen.frame.height - top - side, width: side, height: side)
let window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
window.level = .floating
window.ignoresMouseEvents = true
window.contentView = Page()
window.orderFrontRegardless()
// Tells the check that the page is up, once it has been drawn.
DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
    print("ready")
    fflush(stdout)
}
app.run()
