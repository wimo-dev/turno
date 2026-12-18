//! What a platform backend does, and the record backend the protocol tests run on.

use std::time::Duration;

use serde::Serialize;

use crate::protocol::{Code, Error, OsEvent, Pane, Result};

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grants {
    pub accessibility: bool,
    pub input_monitoring: bool,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// A top-level window. `pid` is null when the window does not say which process owns it.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct WindowInfo {
    pub pid: Option<u32>,
    pub window: u64,
    pub bounds: Bounds,
}

/// The active window, or nulls when the window manager names none.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct Frontmost {
    pub pid: Option<u32>,
    pub window: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Confirmation {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// One per platform: X11 on Linux, Quartz on macOS. Coordinates are global screen points.
pub trait Backend {
    /// `linux` or `darwin`, as Node names them.
    fn platform(&self) -> &'static str;
    /// The display the backend drives, which also names its input lock.
    fn display(&self) -> String;
    fn grants(&self) -> Grants;
    /// Whether a window manager runs on the display.
    fn wm(&mut self) -> Result<bool>;
    /// A post request arrived: stops asked for before it no longer count (an exit still does),
    /// and a backend that cannot tell its own input from the person's refuses it.
    fn arm(&mut self) -> Result<()>;
    /// The error a stop asked for since `arm` ends the post with, if one was.
    fn check_stop(&self) -> Result<()>;
    /// Posts the events in order and returns how many were posted. A request that cannot be
    /// carried out in full is refused before anything is posted.
    fn post(&mut self, events: &[OsEvent]) -> Result<usize>;
    fn cursor(&mut self) -> Result<Point>;
    fn window_at(&mut self, point: Point) -> Result<Option<WindowInfo>>;
    fn frontmost(&mut self) -> Result<Frontmost>;
    /// Turns the `user-input` events on or off. The double Escape that sends `kill` is always on.
    fn watch(&mut self, on: bool) -> Result<()>;
    fn confirm(&mut self, title: &str, message: &str, timeout: Duration) -> Result<Confirmation>;
    /// A handle another thread calls to stop a post in progress because the helper is exiting.
    fn stopper(&self) -> Box<dyn Fn() + Send + Sync>;
    /// Releases every key and button the helper holds down.
    fn release_all(&mut self) -> Result<()>;
    fn open_settings(&mut self, pane: Pane) -> Result<()>;
}

pub fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    }
}

/// Posts nothing and keeps the events, for tests of the protocol on any machine.
#[derive(Default)]
pub struct Record {
    pub events: Vec<OsEvent>,
}

impl Backend for Record {
    fn platform(&self) -> &'static str {
        node_platform()
    }

    fn display(&self) -> String {
        "record".into()
    }

    fn grants(&self) -> Grants {
        Grants {
            accessibility: true,
            input_monitoring: true,
        }
    }

    fn wm(&mut self) -> Result<bool> {
        Ok(false)
    }

    fn arm(&mut self) -> Result<()> {
        Ok(())
    }

    fn check_stop(&self) -> Result<()> {
        Ok(())
    }

    fn post(&mut self, events: &[OsEvent]) -> Result<usize> {
        self.events.extend_from_slice(events);
        Ok(events.len())
    }

    fn cursor(&mut self) -> Result<Point> {
        let last = self.events.iter().rev().find_map(|e| match e {
            OsEvent::Move { x, y } => Some(Point { x: *x, y: *y }),
            _ => None,
        });
        Ok(last.unwrap_or(Point { x: 0, y: 0 }))
    }

    fn window_at(&mut self, _point: Point) -> Result<Option<WindowInfo>> {
        Ok(None)
    }

    fn frontmost(&mut self) -> Result<Frontmost> {
        Ok(Frontmost {
            pid: None,
            window: None,
        })
    }

    fn watch(&mut self, _on: bool) -> Result<()> {
        Ok(())
    }

    fn confirm(
        &mut self,
        _title: &str,
        _message: &str,
        _timeout: Duration,
    ) -> Result<Confirmation> {
        Ok(Confirmation {
            ok: false,
            message: Some("the record backend shows no dialog".into()),
        })
    }

    fn stopper(&self) -> Box<dyn Fn() + Send + Sync> {
        Box::new(|| {})
    }

    fn release_all(&mut self) -> Result<()> {
        Ok(())
    }

    fn open_settings(&mut self, _pane: Pane) -> Result<()> {
        Err(Error::new(
            Code::Refused,
            "the record backend has no settings",
        ))
    }
}
