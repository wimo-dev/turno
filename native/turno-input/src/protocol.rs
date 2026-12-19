//! The wire protocol: one JSON object per line on stdin and stdout.
//!
//! A request is `{ "id": number, "op": string, ...args }`. Its answer is
//! `{ "id", "ok": true, "result" }` or `{ "id", "ok": false, "code", "message" }`.
//! Events the helper sends on its own carry no `id`: `{ "event": "user-input", "kind", "at" }`
//! and `{ "event": "kill" }`.

use serde::Deserialize;
use serde_json::{Value, json};

/// The error codes an answer can carry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    /// The request is malformed, or asks for something the helper never does.
    Refused,
    /// Another caller holds the display's input lock.
    Busy,
    /// The active keyboard layout cannot type the character.
    Untypable,
    /// The person moved, clicked, scrolled or typed during the post.
    TakenOver,
    /// The helper lacks an OS permission it needs (macOS: Accessibility, Input Monitoring).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Grant,
    /// The backend failed.
    Helper,
}

impl Code {
    pub fn as_str(self) -> &'static str {
        match self {
            Code::Refused => "INPUT_REFUSED",
            Code::Busy => "INPUT_BUSY",
            Code::Untypable => "INPUT_UNTYPABLE",
            Code::TakenOver => "INPUT_TAKEN_OVER",
            Code::Grant => "INPUT_GRANT",
            Code::Helper => "INPUT_HELPER",
        }
    }
}

#[derive(Debug)]
pub struct Error {
    pub code: Code,
    pub message: String,
}

impl Error {
    pub fn new(code: Code, message: impl Into<String>) -> Error {
        Error {
            code,
            message: message.into(),
        }
    }
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Button {
    Left,
    Right,
    Middle,
}

/// The keys an `OSEvent` can press by name. Text goes through `char` events, and there are
/// no modifiers: the helper never sends a chord.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
pub enum Key {
    Enter,
    Tab,
    Escape,
    ArrowUp,
    ArrowDown,
    ArrowLeft,
    ArrowRight,
    Backspace,
    Delete,
    Space,
    Home,
    End,
    PageUp,
    PageDown,
}

/// Coordinates are global screen points: macOS points, X11 pixels. The unit of `wheel` is one
/// whole notch of the wheel: positive `dy` scrolls down, positive `dx` right.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum OsEvent {
    Move { x: i32, y: i32 },
    Down { button: Button },
    Up { button: Button },
    Wheel { dx: i32, dy: i32 },
    Key { key: Key, down: bool },
    Char { ch: char },
    Sleep { ms: u64 },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostArgs {
    pub events: Vec<OsEvent>,
    /// How long to wait for the display's input lock before `INPUT_BUSY`.
    #[serde(default)]
    pub wait_ms: u64,
}

#[derive(Debug, Deserialize)]
pub struct PointArgs {
    pub x: i32,
    pub y: i32,
}

#[derive(Debug, Deserialize)]
pub struct WatchArgs {
    pub on: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmArgs {
    pub title: String,
    pub message: String,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Pane {
    Accessibility,
    InputMonitoring,
}

#[derive(Debug, Deserialize)]
pub struct OpenSettingsArgs {
    pub pane: Pane,
}

#[derive(Debug)]
pub enum Request {
    Hello,
    Post(PostArgs),
    Cursor,
    WindowAt(PointArgs),
    Frontmost,
    Watch(WatchArgs),
    Confirm(ConfirmArgs),
    ReleaseAll,
    OpenSettings(OpenSettingsArgs),
}

/// Parses one line. The id comes back even when the rest of the request is refused, and is
/// `null` when the line is not an object with a numeric `id`.
pub fn parse(line: &str) -> (Option<u64>, Result<Request>) {
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(e) => {
            return (
                None,
                Err(Error::new(Code::Refused, format!("not a JSON line: {e}"))),
            );
        }
    };
    let id = value.get("id").and_then(Value::as_u64);
    if id.is_none() {
        return (
            None,
            Err(Error::new(Code::Refused, "the request has no numeric id")),
        );
    }
    let Some(op) = value.get("op").and_then(Value::as_str) else {
        return (id, Err(Error::new(Code::Refused, "the request has no op")));
    };
    let request = match op {
        "hello" => Ok(Request::Hello),
        "post" => args(&value).map(Request::Post),
        "cursor" => Ok(Request::Cursor),
        "windowAt" => args(&value).map(Request::WindowAt),
        "frontmost" => Ok(Request::Frontmost),
        "watch" => args(&value).map(Request::Watch),
        "confirm" => args(&value).map(Request::Confirm),
        "releaseAll" => Ok(Request::ReleaseAll),
        "openSettings" => args(&value).map(Request::OpenSettings),
        other => Err(Error::new(Code::Refused, format!("unknown op {other:?}"))),
    };
    (id, request)
}

fn args<T: serde::de::DeserializeOwned>(value: &Value) -> Result<T> {
    T::deserialize(value).map_err(|e| Error::new(Code::Refused, format!("bad arguments: {e}")))
}

pub fn answer(id: Option<u64>, result: Result<Value>) -> Value {
    match result {
        Ok(result) => json!({ "id": id, "ok": true, "result": result }),
        Err(e) => json!({ "id": id, "ok": false, "code": e.code.as_str(), "message": e.message }),
    }
}
