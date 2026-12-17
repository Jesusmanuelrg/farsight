import AppKit
import ApplicationServices

/// Skydive is driven through its own Session menu, which works whichever app is in front.
/// The menu also tells what Skydive is doing: its items change with the session.
enum Skydive {
    enum State: String, Encodable {
        case off // not running
        case idle
        case voice // a voice session is open: Skydive is listening
        case working // busy without a voice session
    }

    enum Action: String {
        case voiceStart = "voice.start"
        case voiceEnd = "voice.end"
        case stop

        var menuTitle: String {
            switch self {
            case .voiceStart: return "Start Voice"
            case .voiceEnd: return "Stop Voice"
            case .stop: return "Stop Skydive"
            }
        }
    }

    private static let bundleID = "com.openai.sky.dive"

    private static func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
        var value: AnyObject?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
        return value as? T
    }

    /// The items of the Session menu by title. nil when Skydive is not running or cannot be read.
    private static func sessionMenu() -> [String: AXUIElement]? {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first else { return nil }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.5) // a hung Skydive must not stall capture
        guard let bar: AXUIElement = attribute(element, kAXMenuBarAttribute),
              let menus: [AXUIElement] = attribute(bar, kAXChildrenAttribute),
              let session = menus.first(where: { attribute($0, kAXTitleAttribute) == "Session" }),
              let lists: [AXUIElement] = attribute(session, kAXChildrenAttribute) else { return nil }
        var items: [String: AXUIElement] = [:]
        for list in lists {
            for item in attribute(list, kAXChildrenAttribute) ?? [AXUIElement]() {
                if let title: String = attribute(item, kAXTitleAttribute), !title.isEmpty { items[title] = item }
            }
        }
        return items
    }

    private static func enabled(_ item: AXUIElement?) -> Bool {
        item.flatMap { attribute($0, kAXEnabledAttribute) as Bool? } ?? false
    }

    static func state() -> State {
        guard let menu = sessionMenu() else { return .off }
        if menu[Action.voiceEnd.menuTitle] != nil { return .voice }
        return enabled(menu[Action.stop.menuTitle]) ? .working : .idle
    }

    /// Ends a talk this or an earlier helper left open: closes Skydive's voice session and puts the Mac's input back.
    /// Without this, a helper that stops mid-talk leaves Skydive listening to the room. Returns what went wrong, if anything.
    @discardableResult
    static func closeOpenTalk() -> [String] {
        guard MicRoute.talkOpen else { return [] }
        let voice = AXIsProcessTrusted() ? perform(.voiceEnd) : nil
        return [voice, MicRoute.release()].compactMap { $0 }
    }

    /// Returns nil when Skydive is in the wanted state afterwards, else why not.
    static func perform(_ action: Action) -> String? {
        guard let menu = sessionMenu() else { return "Skydive is not running" }
        // Already there: starting an open voice session, or ending or stopping when there is nothing to end.
        switch action {
        case .voiceStart: if menu[Action.voiceEnd.menuTitle] != nil { return nil }
        case .voiceEnd: if menu[Action.voiceEnd.menuTitle] == nil { return nil }
        case .stop: if !enabled(menu[action.menuTitle]) { return nil }
        }
        guard let item = menu[action.menuTitle], enabled(item) else { return "Skydive has no \"\(action.menuTitle)\" right now" }
        let result = AXUIElementPerformAction(item, kAXPressAction as CFString)
        return result == .success ? nil : "Skydive did not accept \"\(action.menuTitle)\" (\(result.rawValue))"
    }
}
