//! The X11 backend against a real X server. It posts input, so it runs only on a display of
//! its own: `TURNO_INPUT_XVFB=1 xvfb-run -a -s "-screen 0 1280x800x24" cargo test --test xvfb -- --ignored`.
#![cfg(target_os = "linux")]

use std::io::IoSlice;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::process::ExitStatusExt;
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::Event;
use x11rb::protocol::xinput::{self, ConnectionExt as _, DeviceType};
use x11rb::protocol::xproto::{
    AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, InputFocus, KeyButMask, PropMode,
    WindowClass,
};
use x11rb::protocol::xtest;
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

struct Helper {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<Value>,
    /// Asynchronous events read while waiting for an answer.
    events: Vec<Value>,
    next_id: u64,
}

impl Helper {
    fn start(lock_dir: &std::path::Path) -> Helper {
        let mut child = Command::new(env!("CARGO_BIN_EXE_turno-input"))
            .env("TURNO_INPUT_BACKEND", "x11")
            .env("TURNO_INPUT_LOCK_DIR", lock_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start turno-input");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let (tx, lines) = channel();
        thread::spawn(move || {
            for line in stdout.lines() {
                let Ok(line) = line else { break };
                if tx
                    .send(serde_json::from_str(&line).expect("a JSON line"))
                    .is_err()
                {
                    break;
                }
            }
        });
        Helper {
            child,
            stdin,
            lines,
            events: Vec::new(),
            next_id: 1,
        }
    }

    /// Sends SIGTERM and waits for the helper to exit.
    fn terminate(&mut self) -> ExitStatus {
        let kill = Command::new("kill")
            .args(["-TERM", &self.child.id().to_string()])
            .status()
            .unwrap();
        assert!(kill.success());
        self.child.wait().unwrap()
    }

    /// Sends a request without waiting for its answer, and returns its id.
    fn send(&mut self, mut request: Value) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        request["id"] = json!(id);
        writeln!(self.stdin, "{request}").unwrap();
        self.stdin.flush().unwrap();
        id
    }

    /// The whole answer to request `id`; events read meanwhile are kept.
    fn answer(&mut self, id: u64) -> Value {
        loop {
            let line = self
                .lines
                .recv_timeout(Duration::from_secs(10))
                .expect("an answer from the helper");
            if line["id"] == json!(id) {
                return line;
            }
            self.events.push(line);
        }
    }

    /// The result of a request that must succeed.
    fn request(&mut self, request: Value) -> Value {
        let id = self.send(request.clone());
        let answer = self.answer(id);
        assert_eq!(answer["ok"], true, "{request} was answered with {answer}");
        answer["result"].clone()
    }

    /// Events that arrive within `window` after the first one, which must come within 5 s.
    fn events_after_first(&mut self, window: Duration) -> Vec<Value> {
        let mut events = std::mem::take(&mut self.events);
        if events.is_empty() {
            events.push(
                self.lines
                    .recv_timeout(Duration::from_secs(5))
                    .expect("an event from the helper"),
            );
        }
        let until = Instant::now() + window;
        loop {
            match self
                .lines
                .recv_timeout(until.saturating_duration_since(Instant::now()))
            {
                Ok(line) => events.push(line),
                Err(RecvTimeoutError::Timeout) => return events,
                Err(RecvTimeoutError::Disconnected) => panic!("the helper exited"),
            }
        }
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A move from Xvfb's own pointer, a slave device that is not XTest's. XTest sends an XI 1
/// device event through the device it names (a core event would go through the XTest slave),
/// and a DeviceMotionNotify carries its absolute position in a DeviceValuator event after it.
/// x11rb's `xtest_fake_input` sends one event, so the request is built by hand.
fn device_motion(conn: &RustConnection, root: u32, x: i32, y: i32) {
    let devices = conn
        .xinput_xi_query_device(0u16)
        .unwrap()
        .reply()
        .unwrap()
        .infos;
    let pointer = devices
        .iter()
        .find(|d| d.type_ == DeviceType::SLAVE_POINTER && !d.name.ends_with(b" XTEST pointer"))
        .expect("Xvfb has a pointer device of its own")
        .deviceid as u8;
    let xtest = conn
        .extension_information(xtest::X11_EXTENSION_NAME)
        .unwrap()
        .unwrap()
        .major_opcode;
    let xi = conn
        .extension_information(xinput::X11_EXTENSION_NAME)
        .unwrap()
        .unwrap()
        .first_event;
    const DEVICE_VALUATOR: u8 = 0;
    const DEVICE_MOTION_NOTIFY: u8 = 5;
    const MORE_EVENTS: u8 = 0x80;
    let mut request = vec![xtest, 2]; // FakeInput
    request.extend_from_slice(&17u16.to_ne_bytes()); // 4 + 2 * 32 bytes, in 4-byte units
    let mut motion = [0u8; 32];
    motion[0] = xi + DEVICE_MOTION_NOTIFY; // detail 0: absolute
    motion[8..12].copy_from_slice(&root.to_ne_bytes());
    motion[31] = pointer | MORE_EVENTS;
    let mut valuators = [0u8; 32];
    valuators[0] = xi + DEVICE_VALUATOR;
    valuators[1] = pointer;
    valuators[6] = 2; // num_valuators
    valuators[7] = 0; // first_valuator
    valuators[8..12].copy_from_slice(&x.to_ne_bytes());
    valuators[12..16].copy_from_slice(&y.to_ne_bytes());
    request.extend_from_slice(&motion);
    request.extend_from_slice(&valuators);
    conn.send_request_without_reply(&[IoSlice::new(&request)], Vec::new())
        .unwrap()
        .check()
        .expect("XTest takes the device motion");
}

/// A key press and release from this test's own connection: another XTest client.
fn tap(conn: &RustConnection, root: u32, keycode: u8) {
    for kind in [2, 3] {
        conn.xtest_fake_input(kind, keycode, x11rb::CURRENT_TIME, root, 0, 0, 0)
            .unwrap()
            .check()
            .unwrap();
    }
}

/// The buttons held down on the core pointer, as a QueryPointer mask.
fn pointer_buttons(conn: &RustConnection, root: u32) -> u16 {
    let mask = conn.query_pointer(root).unwrap().reply().unwrap().mask;
    u16::from(mask) & 0x1f00
}

/// Waits until the post in progress has pressed a button, so it is in its sleep.
fn wait_for_button(conn: &RustConnection, root: u32) {
    let until = Instant::now() + Duration::from_secs(5);
    while pointer_buttons(conn, root) == 0 {
        assert!(Instant::now() < until, "the post did not press the button");
        thread::sleep(Duration::from_millis(10));
    }
}

#[track_caller]
fn assert_nothing_held(conn: &RustConnection, root: u32) {
    assert_eq!(pointer_buttons(conn, root), 0, "a button is held");
    let keys = conn.query_keymap().unwrap().reply().unwrap().keys;
    assert!(
        keys.iter().all(|&byte| byte == 0),
        "a key is held: {keys:?}"
    );
}

/// Waits until another process holds the lock file.
fn wait_until_locked(path: &std::path::Path) {
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path)
            .unwrap();
        match file.try_lock() {
            Err(std::fs::TryLockError::WouldBlock) => return,
            Ok(()) => drop(file),
            Err(e) => panic!("cannot try the lock: {e:?}"),
        }
        assert!(Instant::now() < until, "flock did not take the lock");
        thread::sleep(Duration::from_millis(10));
    }
}

/// Every event the window got so far: the sync makes the server send what it has.
fn drain(conn: &RustConnection) -> Vec<Event> {
    conn.sync().unwrap();
    std::iter::from_fn(|| conn.poll_for_event().unwrap()).collect()
}

#[test]
#[ignore = "posts input: run under xvfb-run with TURNO_INPUT_XVFB=1"]
fn x11_backend_posts_types_and_watches() {
    if std::env::var("TURNO_INPUT_XVFB").as_deref() != Ok("1") {
        eprintln!("skipped: TURNO_INPUT_XVFB=1 is not set, and this test posts input to $DISPLAY");
        return;
    }
    let (conn, screen) = RustConnection::connect(None).expect("an X server on $DISPLAY");
    let root = conn.setup().roots[screen].root;
    let window = conn.generate_id().unwrap();
    let mask = EventMask::BUTTON_PRESS
        | EventMask::BUTTON_RELEASE
        | EventMask::KEY_PRESS
        | EventMask::STRUCTURE_NOTIFY;
    conn.create_window(
        0,
        window,
        root,
        0,
        0,
        1280,
        800,
        0,
        WindowClass::INPUT_OUTPUT,
        0,
        &CreateWindowAux::new().override_redirect(1).event_mask(mask),
    )
    .unwrap();
    conn.map_window(window).unwrap();
    conn.flush().unwrap();
    while !matches!(conn.wait_for_event().unwrap(), Event::MapNotify(_)) {}
    conn.set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME)
        .unwrap();
    drain(&conn);

    let lock_dir = std::env::temp_dir().join(format!("turno-input-xvfb-{}", std::process::id()));
    let mut helper = Helper::start(&lock_dir);
    assert_eq!(
        helper.request(json!({ "op": "hello" }))["platform"],
        "linux"
    );

    // A click at (100,100): one press and one release, where the move put the pointer.
    helper.request(json!({ "op": "post", "events": [
        { "type": "move", "x": 100, "y": 100 },
        { "type": "down", "button": "left" },
        { "type": "up", "button": "left" },
    ] }));
    let clicks: Vec<(&str, u8, i16, i16)> = drain(&conn)
        .iter()
        .filter_map(|e| match e {
            Event::ButtonPress(e) if e.event == window => {
                Some(("press", e.detail, e.event_x, e.event_y))
            }
            Event::ButtonRelease(e) if e.event == window => {
                Some(("release", e.detail, e.event_x, e.event_y))
            }
            _ => None,
        })
        .collect();
    assert_eq!(clicks, [("press", 1, 100, 100), ("release", 1, 100, 100)]);
    assert_eq!(
        helper.request(json!({ "op": "cursor" })),
        json!({ "x": 100, "y": 100 })
    );

    // `ñ` is not on the US layout, so it goes through a spare keycode; `@` needs Shift.
    helper.request(json!({ "op": "post", "events": [{ "type": "char", "ch": "ñ" }, { "type": "char", "ch": "@" }] }));
    let events = drain(&conn);
    let setup = conn.setup();
    let (min, max) = (setup.min_keycode, setup.max_keycode);
    let map = conn
        .get_keyboard_mapping(min, max - min + 1)
        .unwrap()
        .reply()
        .unwrap();
    let per = usize::from(map.keysyms_per_keycode);
    let typed: Vec<u32> = events
        .iter()
        .filter_map(|e| match e {
            Event::KeyPress(e) => {
                let shift = u16::from(e.state) & u16::from(KeyButMask::SHIFT) != 0;
                let columns = &map.keysyms[usize::from(e.detail - min) * per..][..per];
                Some(if shift && columns[1] != 0 {
                    columns[1]
                } else {
                    columns[0]
                })
            }
            _ => None,
        })
        .filter(|&keysym| keysym != 0xffe1 && keysym != 0xffe2)
        .collect();
    assert_eq!(typed, [0xf1, 0x40], "keysyms typed: {typed:x?}");

    // With `watch` off, a double Escape from another XTest client (the person through VNC,
    // say) stops a post in its sleep: it answers an error and nothing stays held.
    let escape = (min..=max)
        .find(|&code| map.keysyms[usize::from(code - min) * per] == 0xff1b)
        .expect("an Escape key");
    let id = helper.send(json!({ "op": "post", "events": [
        { "type": "down", "button": "left" },
        { "type": "sleep", "ms": 3000 },
        { "type": "key", "key": "Tab", "down": true },
        { "type": "down", "button": "right" },
    ] }));
    wait_for_button(&conn, root);
    for _ in 0..2 {
        tap(&conn, root, escape);
    }
    let answer = helper.answer(id);
    assert_eq!(answer["code"], "INPUT_TAKEN_OVER", "{answer}");
    assert!(
        answer["message"]
            .as_str()
            .unwrap()
            .contains("double Escape"),
        "{answer}"
    );
    assert_nothing_held(&conn, root);
    let events = helper.events_after_first(Duration::from_millis(300));
    assert_eq!(events, [json!({ "event": "kill" })]);

    // With `watch` on, the helper's own moves give nothing; another client's XTest move and a
    // move from Xvfb's own pointer device (not XTest) each give one `user-input`.
    helper.request(json!({ "op": "watch", "on": true }));
    helper.request(json!({ "op": "post", "events": [{ "type": "move", "x": 200, "y": 200 }, { "type": "move", "x": 300, "y": 300 }] }));
    conn.xtest_fake_input(6, 0, x11rb::CURRENT_TIME, root, 400, 400, 0)
        .unwrap()
        .check()
        .unwrap();
    // A move wrongly taken for the person's would come before this one, or within the window.
    let events = helper.events_after_first(Duration::from_millis(500));
    assert_eq!(events.len(), 1, "events: {events:?}");
    assert_eq!(events[0]["event"], "user-input");
    assert_eq!(events[0]["kind"], "mouse");
    device_motion(&conn, root, 500, 500);
    let events = helper.events_after_first(Duration::from_millis(500));
    assert_eq!(events.len(), 1, "events: {events:?}");
    assert_eq!(events[0]["kind"], "mouse");
    assert_eq!(
        helper.request(json!({ "op": "cursor" })),
        json!({ "x": 500, "y": 500 }),
        "the device move did reach the pointer"
    );

    // ...and the person's move stops a post in progress, which releases what it held.
    let id = helper.send(json!({ "op": "post", "events": [
        { "type": "down", "button": "left" },
        { "type": "sleep", "ms": 3000 },
        { "type": "down", "button": "right" },
    ] }));
    wait_for_button(&conn, root);
    conn.xtest_fake_input(6, 0, x11rb::CURRENT_TIME, root, 600, 600, 0)
        .unwrap()
        .check()
        .unwrap();
    let answer = helper.answer(id);
    assert_eq!(answer["code"], "INPUT_TAKEN_OVER", "{answer}");
    assert_nothing_held(&conn, root);
    helper.request(json!({ "op": "watch", "on": false }));
    helper.events.clear();

    // A post that waits for the display lock, which another process holds, is stopped by the
    // person's move (`watch` on) or a double Escape (`watch` off) before the lock is free, and
    // posts nothing.
    let display = std::env::var("DISPLAY").unwrap();
    assert!(!display.contains('.'), "the lock name is DISPLAY as is");
    let lock_file = lock_dir.join(format!("{display}.lock"));
    for watch in [true, false] {
        helper.request(json!({ "op": "watch", "on": watch }));
        drain(&conn);
        // --no-fork: flock itself runs `sleep`, so killing it frees the lock.
        let mut holder = Command::new("flock")
            .arg("--no-fork")
            .arg(&lock_file)
            .args(["sleep", "5"])
            .spawn()
            .expect("flock");
        wait_until_locked(&lock_file);
        let started = Instant::now();
        let id = helper.send(json!({ "op": "post", "waitMs": 10000, "events": [
            { "type": "move", "x": 700, "y": 700 },
            { "type": "down", "button": "left" },
            { "type": "up", "button": "left" },
        ] }));
        // Time for the helper to read the request and start waiting for the lock.
        thread::sleep(Duration::from_millis(300));
        if watch {
            conn.xtest_fake_input(6, 0, x11rb::CURRENT_TIME, root, 650, 650, 0)
                .unwrap()
                .check()
                .unwrap();
        } else {
            tap(&conn, root, escape);
            tap(&conn, root, escape);
        }
        let answer = helper.answer(id);
        assert_eq!(answer["code"], "INPUT_TAKEN_OVER", "{answer}");
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "it waited for the lock"
        );
        assert_ne!(
            helper.request(json!({ "op": "cursor" })),
            json!({ "x": 700, "y": 700 })
        );
        let pressed = drain(&conn)
            .iter()
            .any(|e| matches!(e, Event::ButtonPress(_)));
        assert!(!pressed, "the post pressed a button");
        let _ = holder.kill();
        let _ = holder.wait();
        helper.events.clear();
    }

    // `wm` follows _NET_SUPPORTING_WM_CHECK on the root: none on bare Xvfb, then one set here.
    assert_eq!(helper.request(json!({ "op": "hello" }))["wm"], false);
    let check = conn
        .intern_atom(false, b"_NET_SUPPORTING_WM_CHECK")
        .unwrap()
        .reply()
        .unwrap()
        .atom;
    conn.change_property32(PropMode::REPLACE, root, check, AtomEnum::WINDOW, &[window])
        .unwrap()
        .check()
        .unwrap();
    assert_eq!(helper.request(json!({ "op": "hello" }))["wm"], true);
    conn.delete_property(root, check).unwrap().check().unwrap();

    // SIGTERM releases what a post left held and puts back the keycode `ñ` was typed with.
    helper.request(json!({ "op": "post", "events": [
        { "type": "down", "button": "left" },
        { "type": "key", "key": "Tab", "down": true },
    ] }));
    assert_ne!(
        pointer_buttons(&conn, root),
        0,
        "the post left the button held"
    );
    let status = helper.terminate();
    assert_eq!(
        status.signal(),
        None,
        "the helper exits by itself: {status:?}"
    );
    assert_eq!(status.code(), Some(128 + 15));
    let map = conn
        .get_keyboard_mapping(min, max - min + 1)
        .unwrap()
        .reply()
        .unwrap();
    assert!(!map.keysyms.contains(&0xf1), "ñ is still mapped");
    assert_nothing_held(&conn, root);

    let _ = std::fs::remove_dir_all(&lock_dir);
}
