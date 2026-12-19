// The other side of the macOS checklist run in CI (checklist.py): a window that records what
// reaches it, and the person's input, sent untagged from another process.
//
//   checklist window <state.json>      selects the Latin American layout, opens a text window,
//                                      prints {"pid","x","y","width","height"} (screen points,
//                                      top-left origin) and writes what reaches it to the file
//   checklist move <x> <y> hid|private an untagged mouse move
//   checklist key <keycode> [count]     untagged presses of a key, 150 ms apart
//   checklist release                   lets every button and the keys used here go
//
// It posts real input, so it refuses to run anywhere but a GitHub-hosted runner.

import Carbon
import Cocoa

let env = ProcessInfo.processInfo.environment
guard env["GITHUB_ACTIONS"] == "true", env["RUNNER_ENVIRONMENT"] == "github-hosted" else {
    FileHandle.standardError.write(
        "checklist: refusing, this posts real input and runs only on a GitHub-hosted runner\n"
            .data(using: .utf8)!)
    exit(2)
}

let args = CommandLine.arguments
func fail(_ message: String) -> Never {
    FileHandle.standardError.write("checklist: \(message)\n".data(using: .utf8)!)
    exit(1)
}

func untagged(_ source: CGEventSource?, _ event: CGEvent?) {
    event?.post(tap: .cghidEventTap)
}

switch args.count > 1 ? args[1] : "" {
case "move":
    guard args.count == 5, let x = Double(args[2]), let y = Double(args[3]) else { fail("move <x> <y> hid|private") }
    let source = CGEventSource(stateID: args[4] == "hid" ? .hidSystemState : .privateState)
    untagged(source, CGEvent(mouseEventSource: source, mouseType: .mouseMoved,
                             mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left))
    exit(0)
case "key":
    guard args.count >= 3, let code = CGKeyCode(args[2]) else { fail("key <keycode> [count]") }
    let count = args.count > 3 ? Int(args[3]) ?? 1 : 1
    let source = CGEventSource(stateID: .privateState)
    for i in 0..<count {
        if i > 0 { usleep(150_000) }
        untagged(source, CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true))
        untagged(source, CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false))
    }
    exit(0)
case "release":
    let source = CGEventSource(stateID: .hidSystemState)
    let at = CGEvent(source: nil)?.location ?? .zero
    for (type, button) in [(CGEventType.leftMouseUp, CGMouseButton.left),
                           (.rightMouseUp, .right), (.otherMouseUp, .center)] {
        untagged(source, CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: at, mouseButton: button))
    }
    // Shift, Option, Return, Escape and the keys the checklist types.
    for code: CGKeyCode in [56, 58, 36, 53, 0, 19, 24, 33, 41] {
        untagged(source, CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false))
    }
    exit(0)
case "window":
    guard args.count == 3 else { fail("window <state.json>") }
    runWindow(state: URL(fileURLWithPath: args[2]))
default:
    fail("unknown mode")
}

final class Recorder: NSTextView {
    var downs: [[Double]] = []
    var ups = 0
    var save: () -> Void = {}

    override func mouseDown(with event: NSEvent) {
        let p = NSEvent.mouseLocation
        let height = NSScreen.screens.first?.frame.height ?? 0
        downs.append([p.x, height - p.y])
        save()
        // The text view tracks the press until the button goes up.
        super.mouseDown(with: event)
        ups += 1
        save()
    }

    // Escape completes words in a text view; the checklist presses it as the person.
    override func complete(_ sender: Any?) {}
    override func cancelOperation(_ sender: Any?) {}

    override func didChangeText() {
        super.didChangeText()
        save()
    }
}

func runWindow(state: URL) -> Never {
    let filter = [kTISPropertyInputSourceID as String: "com.apple.keylayout.LatinAmerican"] as CFDictionary
    guard let list = TISCreateInputSourceList(filter, true)?.takeRetainedValue() as? [TISInputSource],
          let latin = list.first,
          TISEnableInputSource(latin) == noErr,
          TISSelectInputSource(latin) == noErr
    else { fail("cannot select the Latin American layout") }

    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let window = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 500, height: 300),
                          styleMask: [.titled], backing: .buffered, defer: false)
    let view = Recorder(frame: NSRect(x: 0, y: 0, width: 500, height: 300))
    view.save = {
        let json: [String: Any] = ["downs": view.downs, "ups": view.ups, "text": view.string]
        if let data = try? JSONSerialization.data(withJSONObject: json) {
            try? data.write(to: state, options: .atomic)
        }
    }
    view.save()
    window.contentView = view
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(view)
    app.activate(ignoringOtherApps: true)

    DispatchQueue.main.async {
        let height = NSScreen.screens.first?.frame.height ?? 0
        let frame = window.contentLayoutRect
        let origin = window.convertPoint(toScreen: frame.origin)
        let ready: [String: Any] = [
            "pid": Int(getpid()),
            "x": origin.x, "y": height - origin.y - frame.height,
            "width": frame.width, "height": frame.height,
        ]
        let data = try! JSONSerialization.data(withJSONObject: ready)
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    }
    app.run()
    exit(0)
}
