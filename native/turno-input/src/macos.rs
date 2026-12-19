//! The macOS backend: Quartz events posted at the HID level, a listen-only event tap on the
//! session that watches the person's input, the window list, and an AppKit dialog.
//!
//! Every event the helper posts carries `TAG` in `kCGEventSourceUserData`. The tap skips tagged
//! events, so anything else it sees is the person's.
//!
//! The Text Input Sources and AppKit want the main thread. It runs the main run loop
//! (`run_main_loop`), requests are served on another thread, and `on_main` hands those calls
//! to the main thread.

use std::cell::Cell;
use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, mpsc};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::date::CFDate;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::number::CFNumber;
use core_foundation::runloop::{
    CFRunLoop, CFRunLoopTimer, CFRunLoopTimerRef, kCFRunLoopCommonModes,
};
use core_foundation::string::{CFString, CFStringRef};
use core_graphics::event::{
    CGEvent, CGEventFlags, CGEventTap, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement,
    CGEventType, CGMouseButton, CallbackResult, EventField, KeyCode, ScrollEventUnit,
};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::{CGPoint, CGRect};
use core_graphics::window::{
    copy_window_info, kCGNullWindowID, kCGWindowAlpha, kCGWindowBounds, kCGWindowLayer,
    kCGWindowListExcludeDesktopElements, kCGWindowListOptionOnScreenOnly, kCGWindowNumber,
    kCGWindowOwnerPID,
};
use foreign_types::ForeignType;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSApplication, NSApplicationActivationPolicy, NSEvent,
    NSWorkspace,
};
use objc2_foundation::NSString;
use serde_json::json;
use turno_input::macos_grants::{self, Gate, Permissions, Refusal};
use turno_input::macos_layout::current::KeyLayout;
use turno_input::macos_layout::{Layer, Layout};

use crate::Out;
use crate::backend::{Backend, Bounds, Confirmation, Frontmost, Grants, Point, WindowInfo};
use crate::protocol::{Button, Code, Error, Key, OsEvent, Pane, Result};

/// In `kCGEventSourceUserData` of every event the helper posts: "turn" in ASCII.
const TAG: i64 = 0x7475_726E;
/// At most one `user-input` of each kind in this time: a mouse can report 1000 moves a second.
const USER_INPUT_EVERY: Duration = Duration::from_millis(50);
/// Escape twice within this time releases everything and sends `kill`.
const DOUBLE_ESCAPE: Duration = Duration::from_millis(1000);
/// How far apart, in points, two presses of a button still count as one double click.
const CLICK_SLOP: f64 = 4.0;

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    static kAXTrustedCheckOptionPrompt: CFStringRef;
    fn AXIsProcessTrusted() -> u8;
    fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> u8;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightListenEventAccess() -> bool;
    fn CGRequestListenEventAccess() -> bool;
    fn CGEventTapEnable(tap: *mut c_void, enable: bool);
    fn CGEventSourceSetLocalEventsSuppressionInterval(source: *mut c_void, seconds: f64);
}

#[repr(C)]
struct DispatchQueue {
    _opaque: [u8; 0],
}

unsafe extern "C" {
    static _dispatch_main_q: DispatchQueue;
    fn dispatch_sync_f(
        queue: *const DispatchQueue,
        context: *mut c_void,
        work: extern "C" fn(*mut c_void),
    );
}

/// Runs the main thread's run loop for good: it serves `on_main` and the dialog.
pub fn run_main_loop() -> ! {
    loop {
        CFRunLoop::run_current();
    }
}

/// Runs `f` on the main thread and waits for it. A panic in `f` comes back to the caller.
fn on_main<R: Send, F: FnOnce(MainThreadMarker) -> R + Send>(f: F) -> R {
    if let Some(mtm) = MainThreadMarker::new() {
        return f(mtm);
    }
    struct Slot<F, R> {
        f: Option<F>,
        result: Option<thread::Result<R>>,
    }
    extern "C" fn run<R, F: FnOnce(MainThreadMarker) -> R>(context: *mut c_void) {
        // SAFETY: `context` is the caller's slot, which waits in dispatch_sync_f meanwhile.
        let slot = unsafe { &mut *context.cast::<Slot<F, R>>() };
        // SAFETY: the main queue runs its work on the main thread.
        let mtm = unsafe { MainThreadMarker::new_unchecked() };
        if let Some(f) = slot.f.take() {
            slot.result = Some(catch_unwind(AssertUnwindSafe(|| f(mtm))));
        }
    }
    let mut slot = Slot::<F, R> {
        f: Some(f),
        result: None,
    };
    // SAFETY: the slot outlives the synchronous call.
    unsafe {
        dispatch_sync_f(
            &raw const _dispatch_main_q,
            (&raw mut slot).cast(),
            run::<R, F>,
        );
    }
    match slot.result {
        Some(Ok(result)) => result,
        Some(Err(panic)) => resume_unwind(panic),
        None => unreachable!("the main queue ran the call"),
    }
}

fn accessibility() -> bool {
    // SAFETY: no arguments.
    unsafe { AXIsProcessTrusted() != 0 }
}

fn listen_access() -> bool {
    // SAFETY: no arguments.
    unsafe { CGPreflightListenEventAccess() }
}

fn helper_error(what: &str) -> Error {
    Error::new(Code::Helper, format!("Quartz: {what}"))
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

/// A source for the helper's events. The person's input is never held back after one of them.
fn source() -> Result<CGEventSource> {
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .map_err(|()| helper_error("cannot create an event source"))?;
    // SAFETY: a live event source.
    unsafe { CGEventSourceSetLocalEventsSuppressionInterval(source.as_ptr().cast(), 0.0) };
    Ok(source)
}

fn post(event: Result<CGEvent>) -> Result<()> {
    let event = event?;
    event.set_integer_value_field(EventField::EVENT_SOURCE_USER_DATA, TAG);
    event.post(CGEventTapLocation::HID);
    Ok(())
}

fn cursor_at(source: &CGEventSource) -> Result<CGPoint> {
    Ok(CGEvent::new(source.clone())
        .map_err(|()| helper_error("cannot read the cursor"))?
        .location())
}

fn mouse_event(
    source: &CGEventSource,
    kind: CGEventType,
    at: CGPoint,
    button: Button,
    clicks: i64,
) -> Result<CGEvent> {
    let cg = match button {
        Button::Left => CGMouseButton::Left,
        Button::Right => CGMouseButton::Right,
        Button::Middle => CGMouseButton::Center,
    };
    let event = CGEvent::new_mouse_event(source.clone(), kind, at, cg)
        .map_err(|()| helper_error("cannot create a mouse event"))?;
    if clicks > 0 {
        event.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, clicks);
    }
    if button == Button::Middle {
        event.set_integer_value_field(EventField::MOUSE_EVENT_BUTTON_NUMBER, 2);
    }
    Ok(event)
}

fn key_event(
    source: &CGEventSource,
    code: u16,
    down: bool,
    flags: CGEventFlags,
) -> Result<CGEvent> {
    let event = CGEvent::new_keyboard_event(source.clone(), code, down)
        .map_err(|()| helper_error("cannot create a key event"))?;
    event.set_flags(flags);
    Ok(event)
}

fn button_type(button: Button, down: bool) -> CGEventType {
    match (button, down) {
        (Button::Left, true) => CGEventType::LeftMouseDown,
        (Button::Left, false) => CGEventType::LeftMouseUp,
        (Button::Right, true) => CGEventType::RightMouseDown,
        (Button::Right, false) => CGEventType::RightMouseUp,
        (Button::Middle, true) => CGEventType::OtherMouseDown,
        (Button::Middle, false) => CGEventType::OtherMouseUp,
    }
}

/// A move with a button held is a drag, or the application sees no drag.
fn move_type(held: Option<Button>) -> CGEventType {
    match held {
        None => CGEventType::MouseMoved,
        Some(Button::Left) => CGEventType::LeftMouseDragged,
        Some(Button::Right) => CGEventType::RightMouseDragged,
        Some(Button::Middle) => CGEventType::OtherMouseDragged,
    }
}

/// Virtual keycodes are key positions, the same on every layout, for these keys. The flags are
/// the ones the keyboard itself sets on them.
fn named_key(key: Key) -> (u16, CGEventFlags) {
    let nav = CGEventFlags::CGEventFlagSecondaryFn;
    let arrow = nav | CGEventFlags::CGEventFlagNumericPad;
    let none = CGEventFlags::empty();
    match key {
        Key::Enter => (KeyCode::RETURN, none),
        Key::Tab => (KeyCode::TAB, none),
        Key::Escape => (KeyCode::ESCAPE, none),
        Key::ArrowUp => (KeyCode::UP_ARROW, arrow),
        Key::ArrowDown => (KeyCode::DOWN_ARROW, arrow),
        Key::ArrowLeft => (KeyCode::LEFT_ARROW, arrow),
        Key::ArrowRight => (KeyCode::RIGHT_ARROW, arrow),
        Key::Backspace => (KeyCode::DELETE, none),
        Key::Delete => (KeyCode::FORWARD_DELETE, nav),
        Key::Space => (KeyCode::SPACE, none),
        Key::Home => (KeyCode::HOME, nav),
        Key::End => (KeyCode::END, nav),
        Key::PageUp => (KeyCode::PAGE_UP, nav),
        Key::PageDown => (KeyCode::PAGE_DOWN, nav),
    }
}

fn layer_flags(layer: Layer) -> CGEventFlags {
    match layer {
        Layer::Plain => CGEventFlags::empty(),
        Layer::Shift => CGEventFlags::CGEventFlagShift,
        Layer::Option => CGEventFlags::CGEventFlagAlternate,
        Layer::ShiftOption => CGEventFlags::CGEventFlagShift | CGEventFlags::CGEventFlagAlternate,
    }
}

#[derive(Clone, Copy)]
enum Step {
    Move(CGPoint),
    Button(Button, bool),
    /// One wheel notch: vertical and horizontal line deltas, positive up and left.
    Wheel(i32, i32),
    Key(u16, bool, CGEventFlags),
    Sleep(Duration),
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
    keys: Vec<u16>,
    buttons: Vec<Button>,
}

struct Inner {
    held: Mutex<Held>,
    /// Held by a release from start to end, so a second one returns only when all is up.
    releasing: Mutex<()>,
    watching: AtomicBool,
    stop: Mutex<Option<Stop>>,
    stop_changed: Condvar,
    out: Out,
}

/// The last press of a button, for the click count a double click needs.
struct LastClick {
    button: Button,
    at: CGPoint,
    when: Instant,
    count: i64,
}

pub struct Mac {
    inner: Arc<Inner>,
    os: Quartz,
    gate: Gate,
    layout: Layout,
    last_click: Option<LastClick>,
}

/// One on-screen window, front to back as the window list gives them.
struct Row {
    pid: Option<u32>,
    number: u64,
    layer: i64,
    alpha: f64,
    bounds: CGRect,
}

fn windows() -> Result<Vec<Row>> {
    let list = copy_window_info(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    )
    .ok_or_else(|| helper_error("cannot read the window list"))?;
    // SAFETY: the keys are constant strings of CoreGraphics.
    let key = |k: CFStringRef| unsafe { CFString::wrap_under_get_rule(k) };
    let (pid_key, number_key, layer_key, alpha_key, bounds_key) = unsafe {
        (
            key(kCGWindowOwnerPID),
            key(kCGWindowNumber),
            key(kCGWindowLayer),
            key(kCGWindowAlpha),
            key(kCGWindowBounds),
        )
    };
    let mut rows = Vec::new();
    for item in list.iter() {
        // SAFETY: the window list holds one dictionary per window.
        let dict: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_get_rule(*item as CFDictionaryRef) };
        let number = |k: &CFString| dict.find(k).and_then(|v| v.downcast::<CFNumber>());
        let Some(bounds) = dict
            .find(&bounds_key)
            .and_then(|v| v.downcast::<CFDictionary>())
            .and_then(|d| CGRect::from_dict_representation(&d))
        else {
            continue;
        };
        rows.push(Row {
            pid: number(&pid_key)
                .and_then(|n| n.to_i64())
                .and_then(|p| u32::try_from(p).ok()),
            number: number(&number_key)
                .and_then(|n| n.to_i64())
                .and_then(|n| u64::try_from(n).ok())
                .unwrap_or(0),
            layer: number(&layer_key).and_then(|n| n.to_i64()).unwrap_or(0),
            alpha: number(&alpha_key).and_then(|n| n.to_f64()).unwrap_or(1.0),
            bounds,
        });
    }
    Ok(rows)
}

fn contains(rect: &CGRect, x: f64, y: f64) -> bool {
    x >= rect.origin.x
        && x < rect.origin.x + rect.size.width
        && y >= rect.origin.y
        && y < rect.origin.y + rect.size.height
}

fn to_bounds(rect: &CGRect) -> Bounds {
    Bounds {
        x: rect.origin.x.round() as i32,
        y: rect.origin.y.round() as i32,
        width: rect.size.width.round().max(0.0) as u32,
        height: rect.size.height.round().max(0.0) as u32,
    }
}

impl Inner {
    fn request_stop(&self, why: Stop) {
        let mut stop = lock(&self.stop);
        if stop.is_none() {
            *stop = Some(why);
        }
        self.stop_changed.notify_all();
    }

    fn check_stop(&self, posted: usize) -> Result<()> {
        match *lock(&self.stop) {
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

    fn release_all(&self) -> Result<()> {
        let _releasing = lock(&self.releasing);
        let held = std::mem::take(&mut *lock(&self.held));
        if held.keys.is_empty() && held.buttons.is_empty() {
            return Ok(());
        }
        let source = source()?;
        for key in held.keys.into_iter().rev() {
            post(key_event(&source, key, false, CGEventFlags::empty()))?;
        }
        let at = cursor_at(&source)?;
        for button in held.buttons.into_iter().rev() {
            post(mouse_event(
                &source,
                button_type(button, false),
                at,
                button,
                0,
            ))?;
        }
        Ok(())
    }

    /// An untagged event: kind 0 mouse, 1 key, 2 wheel.
    fn person(
        &self,
        kind: usize,
        escape: bool,
        last_escape: &Cell<Option<Instant>>,
        last_sent: &Cell<[Option<Instant>; 3]>,
    ) {
        let now = Instant::now();
        if self.watching.load(Ordering::SeqCst) {
            self.request_stop(Stop::Person);
            let mut sent = last_sent.get();
            if sent[kind].is_none_or(|at| now.duration_since(at) >= USER_INPUT_EVERY) {
                sent[kind] = Some(now);
                last_sent.set(sent);
                let kind = ["mouse", "key", "wheel"][kind];
                self.out
                    .send(&json!({ "event": "user-input", "kind": kind, "at": now_ms() }));
            }
        }
        if !escape {
            return;
        }
        if last_escape
            .get()
            .is_some_and(|at| now.duration_since(at) <= DOUBLE_ESCAPE)
        {
            last_escape.set(None);
            // The stop comes first: a post that sends one more event after the release below
            // sees it and releases again.
            self.request_stop(Stop::Kill);
            if let Err(e) = self.release_all() {
                eprintln!(
                    "turno-input: release after the double Escape failed: {}",
                    e.message
                );
            }
            self.out.send(&json!({ "event": "kill" }));
        } else {
            last_escape.set(Some(now));
        }
    }
}

/// Starts the listen-only tap on its own thread and run loop. False when macOS refuses it.
fn start_tap(inner: &Arc<Inner>) -> bool {
    let (tx, rx) = mpsc::channel();
    let watcher = Arc::clone(inner);
    thread::spawn(move || {
        let port = Arc::new(AtomicPtr::new(std::ptr::null_mut::<c_void>()));
        let tap_port = Arc::clone(&port);
        let last_escape = Cell::new(None);
        let last_sent = Cell::new([None; 3]);
        let interest = vec![
            CGEventType::MouseMoved,
            CGEventType::LeftMouseDown,
            CGEventType::RightMouseDown,
            CGEventType::OtherMouseDown,
            CGEventType::LeftMouseDragged,
            CGEventType::RightMouseDragged,
            CGEventType::OtherMouseDragged,
            CGEventType::ScrollWheel,
            CGEventType::KeyDown,
            CGEventType::FlagsChanged,
        ];
        let tap = CGEventTap::new(
            CGEventTapLocation::Session,
            CGEventTapPlacement::HeadInsertEventTap,
            CGEventTapOptions::ListenOnly,
            interest,
            move |_proxy, kind, event| {
                if matches!(
                    kind,
                    CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput
                ) {
                    let port = tap_port.load(Ordering::SeqCst);
                    if !port.is_null() {
                        // SAFETY: the tap's own mach port, alive while the tap is.
                        unsafe { CGEventTapEnable(port, true) };
                    }
                    return CallbackResult::Keep;
                }
                if event.get_integer_value_field(EventField::EVENT_SOURCE_USER_DATA) == TAG {
                    return CallbackResult::Keep;
                }
                let class = match kind {
                    CGEventType::KeyDown | CGEventType::FlagsChanged => 1,
                    CGEventType::ScrollWheel => 2,
                    _ => 0,
                };
                let escape = matches!(kind, CGEventType::KeyDown)
                    && event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE)
                        == i64::from(KeyCode::ESCAPE)
                    && event.get_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT) == 0;
                watcher.person(class, escape, &last_escape, &last_sent);
                CallbackResult::Keep
            },
        );
        let Ok(tap) = tap else {
            let _ = tx.send(false);
            return;
        };
        port.store(
            tap.mach_port().as_concrete_TypeRef().cast(),
            Ordering::SeqCst,
        );
        let Ok(loop_source) = tap.mach_port().create_runloop_source(0) else {
            let _ = tx.send(false);
            return;
        };
        // SAFETY: a constant string of CoreFoundation.
        CFRunLoop::get_current().add_source(&loop_source, unsafe { kCFRunLoopCommonModes });
        tap.enable();
        let _ = tx.send(true);
        CFRunLoop::run_current();
    });
    rx.recv().unwrap_or(false)
}

/// The permissions as macOS answers them, and the tap of `inner`.
struct Quartz {
    inner: Arc<Inner>,
}

impl Permissions for Quartz {
    fn accessibility(&self) -> bool {
        accessibility()
    }

    fn input_monitoring(&self) -> bool {
        listen_access()
    }

    fn start_tap(&mut self) -> bool {
        start_tap(&self.inner)
    }

    fn request(&mut self, pane: macos_grants::Pane) -> std::result::Result<(), String> {
        let anchor = match pane {
            macos_grants::Pane::Accessibility => {
                // SAFETY: a constant string of ApplicationServices, and a live dictionary.
                unsafe {
                    let prompt = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
                    let options =
                        CFDictionary::from_CFType_pairs(&[(prompt, CFBoolean::true_value())]);
                    AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef());
                }
                "Privacy_Accessibility"
            }
            macos_grants::Pane::InputMonitoring => {
                // SAFETY: no arguments.
                unsafe { CGRequestListenEventAccess() };
                "Privacy_ListenEvent"
            }
        };
        let url = format!("x-apple.systempreferences:com.apple.preference.security?{anchor}");
        let status = Command::new("/usr/bin/open")
            .arg(&url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .status()
            .map_err(|e| format!("cannot run open: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("open {url} failed ({status})"))
        }
    }
}

fn refused(refusal: Refusal) -> Error {
    let code = match refusal {
        Refusal::Missing(_) => Code::Grant,
        Refusal::TapFailed => Code::Helper,
    };
    Error::new(code, refusal.message())
}

/// Ends the dialog of `confirm` as unanswered.
extern "C" fn abort_modal(_timer: CFRunLoopTimerRef, _info: *mut c_void) {
    if let Some(mtm) = MainThreadMarker::new() {
        NSApplication::sharedApplication(mtm).abortModal();
    }
}

impl Mac {
    pub fn open(out: Out) -> std::result::Result<Mac, String> {
        let inner = Arc::new(Inner {
            held: Mutex::new(Held::default()),
            releasing: Mutex::new(()),
            watching: AtomicBool::new(false),
            stop: Mutex::new(None),
            stop_changed: Condvar::new(),
            out,
        });
        let mut os = Quartz {
            inner: Arc::clone(&inner),
        };
        let gate = Gate::open(&mut os);
        Ok(Mac {
            inner,
            os,
            gate,
            layout: Layout::default(),
            last_click: None,
        })
    }

    /// The presses that type `ch` on the active layout, read again when it changed.
    fn char_steps(&mut self, ch: char, layout_read: &mut bool) -> Result<Vec<Step>> {
        let press = |code: u16, flags: CGEventFlags| {
            vec![Step::Key(code, true, flags), Step::Key(code, false, flags)]
        };
        match ch {
            '\n' => return Ok(press(KeyCode::RETURN, CGEventFlags::empty())),
            '\t' => return Ok(press(KeyCode::TAB, CGEventFlags::empty())),
            _ if ch.is_control() => {
                return Err(Error::new(
                    Code::Untypable,
                    format!("{ch:?} is not a character to type"),
                ));
            }
            _ => {}
        }
        if !*layout_read {
            let key_layout = on_main(|_| KeyLayout::read()).ok_or_else(|| {
                Error::new(
                    Code::Untypable,
                    "the active keyboard layout has no key table to type with",
                )
            })?;
            self.layout
                .refresh(&mut |k, l, s| key_layout.probe(k, l, s));
            *layout_read = true;
        }
        let strokes = self.layout.strokes(ch).ok_or_else(|| {
            Error::new(
                Code::Untypable,
                format!("the keyboard layout cannot type {ch:?}"),
            )
        })?;
        Ok(strokes
            .iter()
            .flat_map(|s| press(s.keycode, layer_flags(s.layer)))
            .collect())
    }

    /// Turns the events into Quartz steps. Everything is resolved before the first event goes
    /// out, so a request the layout cannot type posts nothing.
    fn plan(&mut self, events: &[OsEvent]) -> Result<Vec<Vec<Step>>> {
        let mut layout_read = false;
        let mut plan = Vec::with_capacity(events.len());
        for event in events {
            let steps = match *event {
                OsEvent::Move { x, y } => {
                    vec![Step::Move(CGPoint::new(f64::from(x), f64::from(y)))]
                }
                OsEvent::Down { button } => vec![Step::Button(button, true)],
                OsEvent::Up { button } => vec![Step::Button(button, false)],
                OsEvent::Wheel { dx, dy } => {
                    let mut steps = Vec::new();
                    // Quartz scrolls up and left on positive deltas; the protocol down and right.
                    for _ in 0..dy.unsigned_abs() {
                        steps.push(Step::Wheel(-dy.signum(), 0));
                    }
                    for _ in 0..dx.unsigned_abs() {
                        steps.push(Step::Wheel(0, -dx.signum()));
                    }
                    steps
                }
                OsEvent::Key { key, down } => {
                    let (code, flags) = named_key(key);
                    vec![Step::Key(code, down, flags)]
                }
                OsEvent::Char { ch } => self.char_steps(ch, &mut layout_read)?,
                OsEvent::Sleep { ms } => vec![Step::Sleep(Duration::from_millis(ms))],
            };
            plan.push(steps);
        }
        Ok(plan)
    }
}

/// The click count of a press: one more than the last press of the same button when it
/// came within the double-click interval and near the same point.
fn click_count(last_click: &mut Option<LastClick>, button: Button, at: CGPoint, down: bool) -> i64 {
    let interval = Duration::from_secs_f64(NSEvent::doubleClickInterval().max(0.0));
    let last = last_click.as_ref().filter(|c| c.button == button);
    if !down {
        return last.map_or(1, |c| c.count);
    }
    let count = match last {
        Some(c)
            if c.when.elapsed() <= interval
                && (c.at.x - at.x).abs() <= CLICK_SLOP
                && (c.at.y - at.y).abs() <= CLICK_SLOP =>
        {
            c.count + 1
        }
        _ => 1,
    };
    *last_click = Some(LastClick {
        button,
        at,
        when: Instant::now(),
        count,
    });
    count
}

fn run(inner: &Inner, last_click: &mut Option<LastClick>, plan: &[Vec<Step>]) -> Result<usize> {
    let source = source()?;
    for (posted, steps) in plan.iter().enumerate() {
        for step in steps {
            inner.check_stop(posted)?;
            match *step {
                Step::Move(at) => {
                    let held = lock(&inner.held).buttons.first().copied();
                    let button = held.unwrap_or(Button::Left);
                    post(mouse_event(&source, move_type(held), at, button, 0))?;
                }
                Step::Button(button, down) => {
                    let at = cursor_at(&source)?;
                    let clicks = click_count(last_click, button, at, down);
                    post(mouse_event(
                        &source,
                        button_type(button, down),
                        at,
                        button,
                        clicks,
                    ))?;
                    let mut held = lock(&inner.held);
                    held.buttons.retain(|&b| b != button);
                    if down {
                        held.buttons.push(button);
                    }
                }
                Step::Wheel(vertical, horizontal) => {
                    let event = CGEvent::new_scroll_event(
                        source.clone(),
                        ScrollEventUnit::LINE,
                        2,
                        vertical,
                        horizontal,
                        0,
                    )
                    .map_err(|()| helper_error("cannot create a wheel event"));
                    post(event)?;
                }
                Step::Key(code, down, flags) => {
                    post(key_event(&source, code, down, flags))?;
                    let mut held = lock(&inner.held);
                    held.keys.retain(|&k| k != code);
                    if down {
                        held.keys.push(code);
                    }
                }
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
    inner.check_stop(plan.len())?;
    Ok(plan.len())
}

/// On every way out (stdin closed, a signal, a panic) nothing stays held down.
impl Drop for Mac {
    fn drop(&mut self) {
        if let Err(e) = self.inner.release_all() {
            eprintln!("turno-input: release on exit failed: {}", e.message);
        }
    }
}

impl Backend for Mac {
    fn platform(&self) -> &'static str {
        "darwin"
    }

    /// One console session, one mouse.
    fn display(&self) -> String {
        "console".into()
    }

    fn grants(&self) -> Grants {
        Grants {
            accessibility: accessibility(),
            input_monitoring: listen_access(),
        }
    }

    fn wm(&mut self) -> Result<bool> {
        Ok(true)
    }

    fn arm(&mut self) -> Result<()> {
        {
            let mut stop = lock(&self.inner.stop);
            if *stop != Some(Stop::Exit) {
                *stop = None;
            }
        }
        self.gate.post(&mut self.os, || ()).map_err(refused)
    }

    fn check_stop(&self) -> Result<()> {
        self.inner.check_stop(0)
    }

    fn post(&mut self, events: &[OsEvent]) -> Result<usize> {
        let plan = self.plan(events)?;
        let Mac {
            inner,
            os,
            gate,
            last_click,
            ..
        } = self;
        // The gate is asked again here, so nothing is posted without the permissions.
        let result = gate
            .post(os, || run(inner, last_click, &plan))
            .map_err(refused)
            .and_then(|posted| posted);
        // A post that does not finish leaves nothing held, whatever stopped it.
        if result.is_err()
            && let Err(e) = self.inner.release_all()
        {
            eprintln!(
                "turno-input: release after a failed post failed: {}",
                e.message
            );
        }
        result
    }

    fn cursor(&mut self) -> Result<Point> {
        let at = cursor_at(&source()?)?;
        Ok(Point {
            x: at.x.round() as i32,
            y: at.y.round() as i32,
        })
    }

    /// The frontmost window under the point, whatever its layer: a menu, a popup or another
    /// application's panel over the page is the window there. Fully transparent windows let
    /// the click through and are skipped.
    fn window_at(&mut self, point: Point) -> Result<Option<WindowInfo>> {
        let (x, y) = (f64::from(point.x), f64::from(point.y));
        Ok(windows()?
            .into_iter()
            .find(|w| w.alpha > 0.0 && contains(&w.bounds, x, y))
            .map(|w| WindowInfo {
                pid: w.pid,
                window: w.number,
                bounds: to_bounds(&w.bounds),
            }))
    }

    /// The active application, and its frontmost normal window (layer 0).
    fn frontmost(&mut self) -> Result<Frontmost> {
        let pid = on_main(|_| {
            NSWorkspace::sharedWorkspace()
                .frontmostApplication()
                .map(|app| app.processIdentifier())
        })
        .and_then(|pid| u32::try_from(pid).ok());
        let window = match pid {
            Some(pid) => windows()?
                .into_iter()
                .find(|w| w.layer == 0 && w.pid == Some(pid))
                .map(|w| w.number),
            None => None,
        };
        Ok(Frontmost { pid, window })
    }

    fn watch(&mut self, on: bool) -> Result<()> {
        if on {
            self.gate.watch(&mut self.os).map_err(refused)?;
        }
        self.inner.watching.store(on, Ordering::SeqCst);
        Ok(())
    }

    /// An alert of the helper's own, in front of the other applications. No answer within the
    /// timeout counts as declined.
    fn confirm(&mut self, title: &str, message: &str, timeout: Duration) -> Result<Confirmation> {
        let (title, message) = (title.to_owned(), message.to_owned());
        let ok = on_main(move |mtm| {
            let app = NSApplication::sharedApplication(mtm);
            app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
            #[allow(deprecated)]
            app.activateIgnoringOtherApps(true);
            let alert = NSAlert::new(mtm);
            alert.setMessageText(&NSString::from_str(&title));
            alert.setInformativeText(&NSString::from_str(&message));
            alert.addButtonWithTitle(&NSString::from_str("Allow"));
            alert.addButtonWithTitle(&NSString::from_str("Cancel"));
            // The modal panel mode is one of the common modes, so the timer fires in the dialog.
            let timer = CFRunLoopTimer::new(
                CFDate::now().abs_time() + timeout.as_secs_f64(),
                0.0,
                0,
                0,
                abort_modal,
                std::ptr::null_mut(),
            );
            let main = CFRunLoop::get_current();
            // SAFETY: a constant string of CoreFoundation.
            let common = unsafe { kCFRunLoopCommonModes };
            main.add_timer(&timer, common);
            let response = alert.runModal();
            main.remove_timer(&timer, common);
            response == NSAlertFirstButtonReturn
        });
        Ok(Confirmation { ok, message: None })
    }

    fn stopper(&self) -> Box<dyn Fn() + Send + Sync> {
        let inner = Arc::clone(&self.inner);
        Box::new(move || inner.request_stop(Stop::Exit))
    }

    fn release_all(&mut self) -> Result<()> {
        self.inner.release_all()
    }

    fn open_settings(&mut self, pane: Pane) -> Result<()> {
        let pane = match pane {
            Pane::Accessibility => macos_grants::Pane::Accessibility,
            Pane::InputMonitoring => macos_grants::Pane::InputMonitoring,
        };
        self.os
            .request(pane)
            .map_err(|e| Error::new(Code::Helper, e))
    }
}
