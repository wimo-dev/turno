// What a GitHub-hosted macOS runner allows the input helper to do: the Accessibility and Input
// Monitoring grants, a listen-only tap that tells tagged events from others, a tagged click and
// key reaching a window of this process, and switching to a Latin American layout.
// It posts real input, so it refuses to run anywhere but a GitHub-hosted runner.

import Carbon
import Cocoa

let env = ProcessInfo.processInfo.environment
guard env["GITHUB_ACTIONS"] == "true", env["RUNNER_ENVIRONMENT"] == "github-hosted" else {
    FileHandle.standardError.write("probe: refusing, this posts real input and runs only on a GitHub-hosted runner\n".data(using: .utf8)!)
    exit(2)
}

let tag: Int64 = 0x7475_726E
var tapTagged = 0
var tapOther = 0
var tapEscapes = 0
var windowClicks = 0
var windowKeys: [String] = []

func report(_ key: String, _ value: Any) { print("probe \(key)=\(value)") }

report("AXIsProcessTrusted", AXIsProcessTrusted())
report("CGPreflightListenEventAccess", CGPreflightListenEventAccess())
report("CGPreflightPostEventAccess", CGPreflightPostEventAccess())

// The listen-only tap the helper uses, on the session tap.
let mask: CGEventMask = [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp, .keyDown]
    .reduce(0) { $0 | (1 << $1.rawValue) }
let tap = CGEvent.tapCreate(
    tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
    eventsOfInterest: mask,
    callback: { _, type, event, _ in
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { return Unmanaged.passUnretained(event) }
        if event.getIntegerValueField(.eventSourceUserData) == tag {
            tapTagged += 1
        } else {
            tapOther += 1
            if type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == 53 { tapEscapes += 1 }
        }
        return Unmanaged.passUnretained(event)
    }, userInfo: nil)
report("tapCreated", tap != nil)
if let tap {
    let source = CFMachPortCreateRunLoopSource(nil, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
}

// A Latin American layout, enabled and selected.
func currentLayout() -> String {
    let source = TISCopyCurrentKeyboardLayoutInputSource().takeRetainedValue()
    let id = TISGetInputSourceProperty(source, kTISPropertyInputSourceID)
    return id.map { Unmanaged<CFString>.fromOpaque($0).takeUnretainedValue() as String } ?? "?"
}
report("layoutBefore", currentLayout())
let filter = [kTISPropertyInputSourceID as String: "com.apple.keylayout.LatinAmerican"] as CFDictionary
if let list = TISCreateInputSourceList(filter, true)?.takeRetainedValue() as? [TISInputSource], let latin = list.first {
    report("latinEnable", TISEnableInputSource(latin))
    report("latinSelect", TISSelectInputSource(latin))
} else {
    report("latinFound", false)
}

final class Recorder: NSView {
    override var acceptsFirstResponder: Bool { true }
    override func mouseDown(with event: NSEvent) { windowClicks += 1 }
    override func keyDown(with event: NSEvent) { windowKeys.append(event.characters ?? "") }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 400, height: 300),
                      styleMask: [.titled], backing: .buffered, defer: false)
let view = Recorder(frame: NSRect(x: 0, y: 0, width: 400, height: 300))
window.contentView = view
window.makeKeyAndOrderFront(nil)
window.makeFirstResponder(view)
app.activate(ignoringOtherApps: true)

func post(_ event: CGEvent?) {
    guard let event else { return }
    event.setIntegerValueField(.eventSourceUserData, value: tag)
    event.post(tap: .cghidEventTap)
}

DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
    report("layoutAfter", currentLayout())
    report("frontmostIsProbe", NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid())
    let screenHeight = NSScreen.screens.first?.frame.height ?? 0
    let frame = window.frame
    let center = CGPoint(x: frame.midX, y: screenHeight - frame.midY)
    report("windowCenter", "\(center.x),\(center.y)")
    let source = CGEventSource(stateID: .hidSystemState)
    source?.localEventsSuppressionInterval = 0
    post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: center, mouseButton: .left))
    post(CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: center, mouseButton: .left))
    post(CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: center, mouseButton: .left))
    // Keycode 41 is ñ on the Latin American layout, ; on US.
    for code: CGKeyCode in [0, 41] {
        post(CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true))
        post(CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false))
    }
    // Someone else's input: untagged, from a private source.
    let other = CGEventSource(stateID: .privateState)
    CGEvent(mouseEventSource: other, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: center.x + 20, y: center.y), mouseButton: .left)?.post(tap: .cghidEventTap)
    for _ in 0..<2 {
        CGEvent(keyboardEventSource: other, virtualKey: 53, keyDown: true)?.post(tap: .cghidEventTap)
        CGEvent(keyboardEventSource: other, virtualKey: 53, keyDown: false)?.post(tap: .cghidEventTap)
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
        report("windowClicks", windowClicks)
        report("windowKeys", windowKeys.joined(separator: "|"))
        report("tapTagged", tapTagged)
        report("tapOther", tapOther)
        report("tapEscapesOther", tapEscapes)
        exit(0)
    }
}
app.run()
