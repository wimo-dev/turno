//! The Linux backend: XTest posts the events, XInput2 raw events watch the person's input.
//!
//! An event is the helper's own only when both hold:
//! - its source is one of the XTEST slaves of the helper's ClientPointer master, the devices its
//!   XTest requests go through;
//! - its sequence number is one of the helper's own XTest requests. The X server stamps an event
//!   with the last request it processed for the receiving connection, and XTest processes the
//!   event inside the request, so the helper's event carries that request's number.
//!
//! A physical device fails the first check. Another XTest client (x11vnc, xdotool) fails the
//! second, so the person's input through VNC still wins.

use std::collections::VecDeque;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::json;
use x11rb::connection::Connection;
use x11rb::cookie::Cookie;
use x11rb::errors::ConnectionError;
use x11rb::protocol::Event;
use x11rb::protocol::xinput::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{self, AtomEnum, ConnectionExt as _, Keysym, Window};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;
use x11rb::x11_utils::TryParse;

use crate::Out;
use crate::backend::{Backend, Bounds, Confirmation, Frontmost, Grants, Point, WindowInfo};
use crate::protocol::{Button, Code, Error, Key, OsEvent, Pane, Result};

/// XInput2's device id for "every master device".
const ALL_MASTER_DEVICES: u16 = 1;
/// XInput2's device id for "every device", which hierarchy changes are selected on.
const ALL_DEVICES: u16 = 0;
/// How many of the helper's own request numbers to remember. Each XTest request is followed by a
/// round trip before the next one, so only the last one can still have events in flight.
const OWN_SEQUENCES: usize = 64;
/// At most one `user-input` of each kind in this time: a mouse can report 1000 moves a second.
const USER_INPUT_EVERY: Duration = Duration::from_millis(50);
/// Escape twice within this time releases everything and sends `kill`.
const DOUBLE_ESCAPE: Duration = Duration::from_millis(1000);

const NO_SYMBOL: Keysym = 0;
const XK_SHIFT_L: Keysym = 0xffe1;
const XK_ESCAPE: Keysym = 0xff1b;

pub struct X11 {
    inner: Arc<Inner>,
    display: String,
    /// Spare keycodes the helper mapped to a keysym the layout lacks, oldest first.
    remapped: Vec<(u8, Keysym)>,
}

struct Inner {
    conn: RustConnection,
    root: Window,
    net_wm_pid: u32,
    net_active_window: u32,
    net_supporting_wm_check: u32,
    /// The XTEST slaves of the helper's master devices, read again when devices come or go.
    xtest_devices: Mutex<Vec<u16>>,
    /// Why the last read of `xtest_devices` failed. Until a read succeeds, the helper cannot
    /// tell its own input from the person's, so it posts nothing and does not watch.
    devices_unknown: Mutex<Option<String>>,
    /// The helper's last XTest request numbers.
    own_sequences: Mutex<VecDeque<u16>>,
    held: Mutex<Held>,
    /// Held by a release from start to end, so a second one (the watcher's after a double
    /// Escape, the post's) returns only when the keys and buttons are up.
    releasing: Mutex<()>,
    watching: AtomicBool,
    /// Why the post in progress must stop, if it must.
    stop: Mutex<Option<Stop>>,
    stop_changed: Condvar,
    out: Out,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stop {
    /// The person moved, clicked, scrolled or typed while `watch` was on.
    Person,
    /// The person pressed Escape twice.
    Kill,
    /// The helper is exiting. It outlasts the start of the next post.
    Exit,
}

#[derive(Default)]
struct Held {
    keys: Vec<u8>,
    buttons: Vec<u8>,
}

fn helper_error(e: impl std::fmt::Display) -> Error {
    Error::new(Code::Helper, format!("X11: {e}"))
}

/// Sends a request and waits for its reply.
fn ask<R: TryParse>(
    cookie: std::result::Result<Cookie<'_, RustConnection, R>, ConnectionError>,
) -> Result<R> {
    cookie.map_err(helper_error)?.reply().map_err(helper_error)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl X11 {
    pub fn open(out: Out) -> std::result::Result<X11, String> {
        let display = std::env::var("DISPLAY").map_err(|_| "DISPLAY is not set".to_string())?;
        let (conn, screen) = RustConnection::connect(None)
            .map_err(|e| format!("cannot open display {display}: {e}"))?;
        let root = conn.setup().roots[screen].root;
        conn.xtest_get_version(2, 2)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| format!("the XTEST extension is missing: {e}"))?;
        let xi = conn
            .xinput_xi_query_version(2, 2)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| format!("the XInputExtension is missing: {e}"))?;
        if (xi.major_version, xi.minor_version) < (2, 1) {
            return Err(format!(
                "XInput {}.{} has no raw events",
                xi.major_version, xi.minor_version
            ));
        }
        let atom = |name: &[u8]| -> std::result::Result<u32, String> {
            Ok(conn
                .intern_atom(false, name)
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?
                .atom)
        };
        let net_wm_pid = atom(b"_NET_WM_PID")?;
        let net_active_window = atom(b"_NET_ACTIVE_WINDOW")?;
        let net_supporting_wm_check = atom(b"_NET_SUPPORTING_WM_CHECK")?;
        // Raw events reach the root window whatever holds a grab. They stay selected for the
        // helper's life, so the double Escape works with `watch` off.
        let mask = xinput::XIEventMask::RAW_MOTION
            | xinput::XIEventMask::RAW_BUTTON_PRESS
            | xinput::XIEventMask::RAW_KEY_PRESS;
        conn.xinput_xi_select_events(
            root,
            &[
                xinput::EventMask {
                    deviceid: ALL_MASTER_DEVICES,
                    mask: vec![mask],
                },
                xinput::EventMask {
                    deviceid: ALL_DEVICES,
                    mask: vec![xinput::XIEventMask::HIERARCHY],
                },
            ],
        )
        .map_err(|e| e.to_string())?
        .check()
        .map_err(|e| format!("cannot select raw input events: {e}"))?;
        let xtest = xtest_devices(&conn)?;
        let inner = Arc::new(Inner {
            conn,
            root,
            net_wm_pid,
            net_active_window,
            net_supporting_wm_check,
            xtest_devices: Mutex::new(xtest),
            devices_unknown: Mutex::new(None),
            own_sequences: Mutex::new(VecDeque::with_capacity(OWN_SEQUENCES)),
            held: Mutex::new(Held::default()),
            releasing: Mutex::new(()),
            watching: AtomicBool::new(false),
            stop: Mutex::new(None),
            stop_changed: Condvar::new(),
            out,
        });
        let escape = escape_keycode(&inner.conn)?;
        let watcher = Arc::clone(&inner);
        thread::spawn(move || watcher.watch_loop(escape));
        Ok(X11 {
            inner,
            display: lock_name(&display),
            remapped: Vec::new(),
        })
    }

    /// The keycode and shift state that type `keysym`, mapping a spare keycode when the layout has
    /// none. The mapping stays until the helper exits or needs the keycode for another keysym,
    /// so the application reads the key under the mapping it was typed with.
    fn keycode_for(
        &mut self,
        keymap: &mut Keymap,
        keysym: Keysym,
        ch: char,
        in_plan: &[u8],
    ) -> Result<(u8, bool)> {
        if let Some(found) = keymap.find(keysym) {
            return Ok(found);
        }
        // With no spare keycode left, the oldest mapping this request does not use is reused.
        let reusable = self
            .remapped
            .iter()
            .map(|&(code, _)| code)
            .find(|code| !in_plan.contains(code));
        let spare = keymap.spare().or(reusable).ok_or_else(|| {
            Error::new(
                Code::Untypable,
                format!("the keyboard layout cannot type {ch:?}"),
            )
        })?;
        keymap.set(&self.inner.conn, spare, keysym)?;
        self.remapped.retain(|(code, _)| *code != spare);
        self.remapped.push((spare, keysym));
        Ok((spare, false))
    }

    /// Turns the events into XTest steps. Everything is resolved before the first event goes
    /// out, so a request the layout cannot type posts nothing.
    fn plan(&mut self, events: &[OsEvent]) -> Result<Vec<Vec<Step>>> {
        let mut keymap = Keymap::read(&self.inner.conn).map_err(helper_error)?;
        let shift = keymap.find(XK_SHIFT_L).map(|(code, _)| code);
        let mut plan = Vec::with_capacity(events.len());
        let mut in_plan = Vec::new();
        for event in events {
            let steps = match *event {
                OsEvent::Move { x, y } => {
                    let coord = |v: i32| {
                        i16::try_from(v).map_err(|_| {
                            Error::new(
                                Code::Refused,
                                format!("coordinate {v} is off any X11 screen"),
                            )
                        })
                    };
                    vec![Step::Fake(
                        xproto::MOTION_NOTIFY_EVENT,
                        0,
                        coord(x)?,
                        coord(y)?,
                    )]
                }
                OsEvent::Down { button } => vec![Step::Fake(
                    xproto::BUTTON_PRESS_EVENT,
                    button_number(button),
                    0,
                    0,
                )],
                OsEvent::Up { button } => vec![Step::Fake(
                    xproto::BUTTON_RELEASE_EVENT,
                    button_number(button),
                    0,
                    0,
                )],
                OsEvent::Wheel { dx, dy } => {
                    let mut steps = Vec::new();
                    for (delta, negative, positive) in [(dy, 4, 5), (dx, 6, 7)] {
                        let button = if delta < 0 { negative } else { positive };
                        for _ in 0..delta.unsigned_abs() {
                            steps.push(Step::Fake(xproto::BUTTON_PRESS_EVENT, button, 0, 0));
                            steps.push(Step::Fake(xproto::BUTTON_RELEASE_EVENT, button, 0, 0));
                        }
                    }
                    steps
                }
                OsEvent::Key { key, down } => {
                    let (code, _) = keymap.find(key_keysym(key)).ok_or_else(|| {
                        Error::new(
                            Code::Untypable,
                            format!("the keyboard layout has no {key:?} key"),
                        )
                    })?;
                    let kind = if down {
                        xproto::KEY_PRESS_EVENT
                    } else {
                        xproto::KEY_RELEASE_EVENT
                    };
                    vec![Step::Fake(kind, code, 0, 0)]
                }
                OsEvent::Char { ch } => {
                    let keysym = char_keysym(ch).ok_or_else(|| {
                        Error::new(
                            Code::Untypable,
                            format!("{ch:?} is not a character to type"),
                        )
                    })?;
                    let (code, shifted) = self.keycode_for(&mut keymap, keysym, ch, &in_plan)?;
                    in_plan.push(code);
                    let press = [
                        Step::Fake(xproto::KEY_PRESS_EVENT, code, 0, 0),
                        Step::Fake(xproto::KEY_RELEASE_EVENT, code, 0, 0),
                    ];
                    match (shifted, shift) {
                        (false, _) => press.to_vec(),
                        (true, Some(shift)) => {
                            let mut steps = vec![Step::Fake(xproto::KEY_PRESS_EVENT, shift, 0, 0)];
                            steps.extend(press);
                            steps.push(Step::Fake(xproto::KEY_RELEASE_EVENT, shift, 0, 0));
                            steps
                        }
                        (true, None) => {
                            return Err(Error::new(
                                Code::Untypable,
                                format!("the keyboard layout has no Shift key to type {ch:?}"),
                            ));
                        }
                    }
                }
                OsEvent::Sleep { ms } => vec![Step::Sleep(Duration::from_millis(ms))],
            };
            plan.push(steps);
        }
        Ok(plan)
    }
}

/// Posts the steps of every event, and stops between two steps when asked to.
fn run(inner: &Inner, plan: &[Vec<Step>]) -> Result<usize> {
    for (posted, steps) in plan.iter().enumerate() {
        for step in steps {
            check_stop(inner, posted)?;
            match *step {
                Step::Fake(kind, detail, x, y) => inner.fake(kind, detail, x, y)?,
                Step::Sleep(duration) => {
                    let stop = lock(&inner.stop);
                    drop(
                        inner
                            .stop_changed
                            .wait_timeout_while(stop, duration, |stop| stop.is_none())
                            .unwrap_or_else(|e| e.into_inner()),
                    );
                }
            }
        }
    }
    // A stop that came during the last step still fails the post, which then releases.
    check_stop(inner, plan.len())?;
    Ok(plan.len())
}

fn check_stop(inner: &Inner, posted: usize) -> Result<()> {
    match inner.stopped() {
        None => Ok(()),
        Some(Stop::Person) => Err(Error::new(
            Code::TakenOver,
            format!("the person took over after {posted} events"),
        )),
        Some(Stop::Kill) => Err(Error::new(
            Code::TakenOver,
            format!("a double Escape stopped the post after {posted} events"),
        )),
        Some(Stop::Exit) => Err(Error::new(Code::Helper, "the helper is exiting")),
    }
}

#[derive(Clone, Copy)]
enum Step {
    /// An XTest event: type, detail (button or keycode), x, y.
    Fake(u8, u8, i16, i16),
    Sleep(Duration),
}

fn button_number(button: Button) -> u8 {
    match button {
        Button::Left => 1,
        Button::Middle => 2,
        Button::Right => 3,
    }
}

fn key_keysym(key: Key) -> Keysym {
    match key {
        Key::Enter => 0xff0d,
        Key::Tab => 0xff09,
        Key::Escape => XK_ESCAPE,
        Key::ArrowUp => 0xff52,
        Key::ArrowDown => 0xff54,
        Key::ArrowLeft => 0xff51,
        Key::ArrowRight => 0xff53,
        Key::Backspace => 0xff08,
        Key::Delete => 0xffff,
        Key::Space => 0x0020,
        Key::Home => 0xff50,
        Key::End => 0xff57,
        Key::PageUp => 0xff55,
        Key::PageDown => 0xff56,
    }
}

/// The keysym of a character: Latin-1 keysyms equal the code point, the rest of Unicode is
/// `0x01000000 + code point`. Control characters other than newline and tab have none.
fn char_keysym(ch: char) -> Option<Keysym> {
    let code = ch as u32;
    match ch {
        '\n' => Some(0xff0d),
        '\t' => Some(0xff09),
        _ if ch.is_control() => None,
        ' '..='~' | '\u{a0}'..='\u{ff}' => Some(code),
        _ => Some(0x0100_0000 + code),
    }
}

/// The core keyboard mapping: for each keycode, its keysyms by column. Column 0 is the plain
/// key, column 1 the key with Shift.
struct Keymap {
    min: u8,
    per: usize,
    keysyms: Vec<Keysym>,
}

impl Keymap {
    fn read(conn: &RustConnection) -> std::result::Result<Keymap, String> {
        let setup = conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let reply = conn
            .get_keyboard_mapping(min, max - min + 1)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| format!("cannot read the keyboard mapping: {e}"))?;
        Ok(Keymap {
            min,
            per: usize::from(reply.keysyms_per_keycode),
            keysyms: reply.keysyms,
        })
    }

    fn columns(&self, index: usize) -> &[Keysym] {
        &self.keysyms[index * self.per..(index + 1) * self.per]
    }

    fn code(&self, index: usize) -> u8 {
        self.min + index as u8
    }

    fn count(&self) -> usize {
        self.keysyms.len() / self.per.max(1)
    }

    /// The first keycode that types `keysym` with no modifier, else with Shift.
    fn find(&self, keysym: Keysym) -> Option<(u8, bool)> {
        let plain = (0..self.count()).find(|&i| self.columns(i)[0] == keysym);
        if let Some(i) = plain {
            return Some((self.code(i), false));
        }
        let lower = match keysym {
            0x41..=0x5a => keysym + 0x20,
            _ => NO_SYMBOL,
        };
        (0..self.count())
            .find(|&i| {
                let columns = self.columns(i);
                let shifted = columns.get(1).copied().unwrap_or(NO_SYMBOL);
                shifted == keysym
                    || (shifted == NO_SYMBOL && lower != NO_SYMBOL && columns[0] == lower)
            })
            .map(|i| (self.code(i), true))
    }

    /// A keycode with no keysym at all, from the top, as xdotool picks it.
    fn spare(&self) -> Option<u8> {
        (0..self.count())
            .rev()
            .find(|&i| self.columns(i).iter().all(|&k| k == NO_SYMBOL))
            .map(|i| self.code(i))
    }

    fn set(&mut self, conn: &RustConnection, code: u8, keysym: Keysym) -> Result<()> {
        let columns = vec![keysym; self.per];
        set_mapping(conn, code, &columns)?;
        let index = usize::from(code - self.min);
        self.keysyms[index * self.per..(index + 1) * self.per].copy_from_slice(&columns);
        Ok(())
    }
}

/// The XTEST slaves of the helper's ClientPointer master and of its paired keyboard: the
/// devices the helper's XTest requests go through.
fn xtest_devices(conn: &RustConnection) -> std::result::Result<Vec<u16>, String> {
    let pointer = conn
        .xinput_xi_get_client_pointer(x11rb::NONE)
        .map_err(|e| e.to_string())?
        .reply()
        .map_err(|e| format!("cannot read the client pointer: {e}"))?
        .deviceid;
    let devices = conn
        .xinput_xi_query_device(ALL_DEVICES)
        .map_err(|e| e.to_string())?
        .reply()
        .map_err(|e| format!("cannot list the input devices: {e}"))?
        .infos;
    let keyboard = devices
        .iter()
        .find(|d| d.deviceid == pointer)
        .map(|d| d.attachment)
        .ok_or_else(|| format!("the client pointer {pointer} is not listed"))?;
    let xtest: Vec<u16> = devices
        .iter()
        .filter(|d| {
            (d.type_ == xinput::DeviceType::SLAVE_POINTER
                && d.attachment == pointer
                && d.name.ends_with(b" XTEST pointer"))
                || (d.type_ == xinput::DeviceType::SLAVE_KEYBOARD
                    && d.attachment == keyboard
                    && d.name.ends_with(b" XTEST keyboard"))
        })
        .map(|d| d.deviceid)
        .collect();
    let has = |kind| {
        devices
            .iter()
            .any(|d| d.type_ == kind && xtest.contains(&d.deviceid))
    };
    if !has(xinput::DeviceType::SLAVE_POINTER) || !has(xinput::DeviceType::SLAVE_KEYBOARD) {
        return Err(
            "the helper's master devices have no attached XTEST pointer and keyboard".into(),
        );
    }
    Ok(xtest)
}

fn escape_keycode(conn: &RustConnection) -> std::result::Result<Option<u8>, String> {
    Ok(Keymap::read(conn)?.find(XK_ESCAPE).map(|(code, _)| code))
}

/// The display a lock file is named after: `:0` and `:0.0` are one display.
fn lock_name(display: &str) -> String {
    match display.rfind(':') {
        Some(colon) => match display[colon..].find('.') {
            Some(dot) => display[..colon + dot].to_string(),
            None => display.to_string(),
        },
        None => display.to_string(),
    }
}

fn set_mapping(conn: &RustConnection, code: u8, columns: &[Keysym]) -> Result<()> {
    conn.change_keyboard_mapping(1, code, columns.len() as u8, columns)
        .map_err(helper_error)?
        .check()
        .map_err(helper_error)
}

impl Inner {
    /// Sends one XTest event and waits for the server to process it. The request number is
    /// recorded under the same lock the watcher takes to classify an event, and the request
    /// is sent while that lock is held: an event this request causes can only reach the
    /// watcher after the request is sent, so the watcher sees the number recorded.
    fn fake(&self, kind: u8, detail: u8, x: i16, y: i16) -> Result<()> {
        let cookie = {
            let mut own = lock(&self.own_sequences);
            let cookie = self
                .conn
                .xtest_fake_input(kind, detail, x11rb::CURRENT_TIME, self.root, x, y, 0)
                .map_err(helper_error)?;
            if own.len() == OWN_SEQUENCES {
                own.pop_front();
            }
            own.push_back(cookie.sequence_number() as u16);
            cookie
        };
        // The round trip moves the connection past this request's number, so later events
        // from anyone else carry another one.
        cookie.check().map_err(helper_error)?;
        let mut held = lock(&self.held);
        match kind {
            xproto::KEY_PRESS_EVENT => held.keys.push(detail),
            xproto::KEY_RELEASE_EVENT => held.keys.retain(|&k| k != detail),
            xproto::BUTTON_PRESS_EVENT => held.buttons.push(detail),
            xproto::BUTTON_RELEASE_EVENT => held.buttons.retain(|&b| b != detail),
            _ => {}
        }
        Ok(())
    }

    fn release_all(&self) -> Result<()> {
        let _releasing = lock(&self.releasing);
        let held = std::mem::take(&mut *lock(&self.held));
        for key in held.keys.into_iter().rev() {
            self.fake(xproto::KEY_RELEASE_EVENT, key, 0, 0)?;
        }
        for button in held.buttons.into_iter().rev() {
            self.fake(xproto::BUTTON_RELEASE_EVENT, button, 0, 0)?;
        }
        Ok(())
    }

    /// Asks the post in progress to stop, and wakes it if it sleeps. A stop already asked for
    /// keeps its reason.
    fn request_stop(&self, why: Stop) {
        let mut stop = lock(&self.stop);
        if stop.is_none() {
            *stop = Some(why);
        }
        self.stop_changed.notify_all();
    }

    /// Fails while the XTEST devices are unknown: the helper's events would read as the person's.
    fn devices_known(&self) -> Result<()> {
        match &*lock(&self.devices_unknown) {
            None => Ok(()),
            Some(why) => Err(Error::new(
                Code::Helper,
                format!("cannot tell the helper's input from the person's: {why}"),
            )),
        }
    }

    fn stopped(&self) -> Option<Stop> {
        *lock(&self.stop)
    }

    /// Whether the helper's own XTest request caused this event (see the module comment).
    fn is_own(&self, source: u16, sequence: u16) -> bool {
        let own = lock(&self.own_sequences);
        lock(&self.xtest_devices).contains(&source) && own.contains(&sequence)
    }

    fn watch_loop(&self, mut escape: Option<u8>) {
        let mut last_escape: Option<Instant> = None;
        let mut last_sent: [Option<Instant>; 3] = [None; 3];
        loop {
            let event = match self.conn.wait_for_event() {
                Ok(event) => event,
                Err(e) => {
                    // Every later request would fail on this connection too.
                    eprintln!("turno-input: the X11 connection closed: {e}");
                    std::process::exit(1);
                }
            };
            let (source, sequence, kind, key) = match &event {
                Event::XinputHierarchy(_) => {
                    match xtest_devices(&self.conn) {
                        Ok(devices) => {
                            *lock(&self.xtest_devices) = devices;
                            *lock(&self.devices_unknown) = None;
                        }
                        Err(e) => {
                            eprintln!("turno-input: cannot read the devices again: {e}");
                            *lock(&self.devices_unknown) = Some(e);
                            lock(&self.xtest_devices).clear();
                        }
                    }
                    continue;
                }
                Event::MappingNotify(_) => {
                    match escape_keycode(&self.conn) {
                        Ok(code) => escape = code,
                        Err(e) => eprintln!("turno-input: cannot read the keyboard again: {e}"),
                    }
                    continue;
                }
                Event::XinputRawMotion(e) => (e.sourceid, e.sequence, 0, None),
                Event::XinputRawButtonPress(e) => (
                    e.sourceid,
                    e.sequence,
                    if (4..=7).contains(&e.detail) { 2 } else { 0 },
                    None,
                ),
                Event::XinputRawKeyPress(e) => (e.sourceid, e.sequence, 1, Some(e.detail)),
                _ => continue,
            };
            if self.is_own(source, sequence) {
                continue;
            }
            let now = Instant::now();
            if self.watching.load(Ordering::SeqCst) {
                self.request_stop(Stop::Person);
                if last_sent[kind].is_none_or(|at| now.duration_since(at) >= USER_INPUT_EVERY) {
                    last_sent[kind] = Some(now);
                    let kind = ["mouse", "key", "wheel"][kind];
                    self.out
                        .send(&json!({ "event": "user-input", "kind": kind, "at": now_ms() }));
                }
            }
            if key.is_some() && key == escape.map(u32::from) {
                if last_escape.is_some_and(|at| now.duration_since(at) <= DOUBLE_ESCAPE) {
                    last_escape = None;
                    // The stop comes first: a post that sends one more event after the release
                    // below sees it and releases again.
                    self.request_stop(Stop::Kill);
                    if let Err(e) = self.release_all() {
                        eprintln!(
                            "turno-input: release after the double Escape failed: {}",
                            e.message
                        );
                    }
                    self.out.send(&json!({ "event": "kill" }));
                } else {
                    last_escape = Some(now);
                }
            }
        }
    }

    fn pid_of(&self, window: Window) -> Result<Option<u32>> {
        let reply =
            ask(self
                .conn
                .get_property(false, window, self.net_wm_pid, AtomEnum::CARDINAL, 0, 1))?;
        Ok(reply.value32().and_then(|mut v| v.next()))
    }

    fn child_at(&self, window: Window, point: Point) -> Result<Window> {
        let (x, y) = (clamp_i16(point.x), clamp_i16(point.y));
        Ok(ask(self.conn.translate_coordinates(self.root, window, x, y))?.child)
    }

    fn bounds(&self, window: Window) -> Result<Bounds> {
        let geometry = ask(self.conn.get_geometry(window))?;
        let origin = ask(self.conn.translate_coordinates(window, self.root, 0, 0))?;
        Ok(Bounds {
            x: i32::from(origin.dst_x),
            y: i32::from(origin.dst_y),
            width: u32::from(geometry.width),
            height: u32::from(geometry.height),
        })
    }
}

fn clamp_i16(v: i32) -> i16 {
    v.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16
}

/// On every way out (stdin closed, a signal, a panic) nothing stays held down and the spare
/// keycodes get their empty mapping back.
impl Drop for X11 {
    fn drop(&mut self) {
        if let Err(e) = self.inner.release_all() {
            eprintln!("turno-input: release on exit failed: {}", e.message);
        }
        for (code, _) in std::mem::take(&mut self.remapped) {
            if let Err(e) = set_mapping(&self.inner.conn, code, &[NO_SYMBOL]) {
                eprintln!("turno-input: cannot restore keycode {code}: {}", e.message);
            }
        }
    }
}

impl Backend for X11 {
    fn platform(&self) -> &'static str {
        "linux"
    }

    fn display(&self) -> String {
        self.display.clone()
    }

    fn grants(&self) -> Grants {
        Grants {
            accessibility: true,
            input_monitoring: true,
        }
    }

    /// An EWMH window manager names its check window on the root.
    fn wm(&mut self) -> Result<bool> {
        let inner = &self.inner;
        let reply = ask(inner.conn.get_property(
            false,
            inner.root,
            inner.net_supporting_wm_check,
            AtomEnum::WINDOW,
            0,
            1,
        ))?;
        Ok(reply
            .value32()
            .and_then(|mut v| v.next())
            .is_some_and(|w| w != x11rb::NONE))
    }

    fn arm(&mut self) -> Result<()> {
        let inner = &self.inner;
        {
            let mut stop = lock(&inner.stop);
            if *stop != Some(Stop::Exit) {
                *stop = None;
            }
        }
        inner.devices_known()
    }

    fn check_stop(&self) -> Result<()> {
        check_stop(&self.inner, 0)
    }

    fn post(&mut self, events: &[OsEvent]) -> Result<usize> {
        let plan = self.plan(events)?;
        let inner = &self.inner;
        // A stop that came while the post waited for the lock or was planned counts: `run`
        // checks before the first step.
        let result = run(inner, &plan);
        // A post that does not finish leaves nothing held, whatever stopped it.
        if result.is_err()
            && let Err(e) = inner.release_all()
        {
            eprintln!(
                "turno-input: release after a failed post failed: {}",
                e.message
            );
        }
        result
    }

    fn stopper(&self) -> Box<dyn Fn() + Send + Sync> {
        let inner = Arc::clone(&self.inner);
        Box::new(move || inner.request_stop(Stop::Exit))
    }

    fn cursor(&mut self) -> Result<Point> {
        let reply = ask(self.inner.conn.query_pointer(self.inner.root))?;
        Ok(Point {
            x: i32::from(reply.root_x),
            y: i32::from(reply.root_y),
        })
    }

    /// The top-level window under the point, and the window inside it that names its process
    /// (a window manager's frame does not).
    fn window_at(&mut self, point: Point) -> Result<Option<WindowInfo>> {
        let inner = &self.inner;
        let top = inner.child_at(inner.root, point)?;
        if top == x11rb::NONE {
            return Ok(None);
        }
        let (mut window, mut pid) = (top, inner.pid_of(top)?);
        let mut depth = 0;
        while pid.is_none() && depth < 4 {
            let child = inner.child_at(window, point)?;
            if child == x11rb::NONE {
                break;
            }
            if let Some(found) = inner.pid_of(child)? {
                (window, pid) = (child, Some(found));
            } else {
                window = child;
            }
            depth += 1;
        }
        let window = if pid.is_some() { window } else { top };
        Ok(Some(WindowInfo {
            pid,
            window: u64::from(window),
            bounds: inner.bounds(window)?,
        }))
    }

    fn frontmost(&mut self) -> Result<Frontmost> {
        let inner = &self.inner;
        let reply = ask(inner.conn.get_property(
            false,
            inner.root,
            inner.net_active_window,
            AtomEnum::WINDOW,
            0,
            1,
        ))?;
        match reply
            .value32()
            .and_then(|mut v| v.next())
            .filter(|&w| w != x11rb::NONE)
        {
            Some(window) => Ok(Frontmost {
                pid: inner.pid_of(window)?,
                window: Some(u64::from(window)),
            }),
            None => Ok(Frontmost {
                pid: None,
                window: None,
            }),
        }
    }

    fn watch(&mut self, on: bool) -> Result<()> {
        if on {
            self.inner.devices_known()?;
        }
        self.inner.watching.store(on, Ordering::SeqCst);
        Ok(())
    }

    fn confirm(&mut self, title: &str, message: &str, timeout: Duration) -> Result<Confirmation> {
        let seconds = timeout.as_millis().div_ceil(1000).max(1);
        let status = Command::new("zenity")
            // One argument each, so a message that starts with `-` is not read as an option.
            .args(["--question", "--no-markup"])
            .arg(format!("--title={title}"))
            .arg(format!("--text={message}"))
            .arg(format!("--timeout={seconds}"))
            // stdin and stdout carry the protocol: the dialog gets neither.
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .status();
        match status.map(|s| s.code()) {
            // zenity exits 0 on yes, 1 on no and 5 on timeout.
            Ok(Some(0)) => Ok(Confirmation {
                ok: true,
                message: None,
            }),
            Ok(Some(1 | 5)) => Ok(Confirmation {
                ok: false,
                message: None,
            }),
            Ok(code) => Err(Error::new(
                Code::Helper,
                format!("zenity failed (exit code {code:?})"),
            )),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Confirmation {
                ok: false,
                message: Some("no dialog program (install zenity)".into()),
            }),
            Err(e) => Err(Error::new(Code::Helper, format!("cannot run zenity: {e}"))),
        }
    }

    fn release_all(&mut self) -> Result<()> {
        self.inner.release_all()
    }

    fn open_settings(&mut self, _pane: Pane) -> Result<()> {
        Err(Error::new(
            Code::Refused,
            "X11 has no input permission to grant",
        ))
    }
}
