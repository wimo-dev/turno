//! turno-input: posts OS input events and watches the person's input for turno-browser.
//! It reads one JSON request per line on stdin and answers on stdout; logs go to stderr.

mod backend;
mod lock;
mod protocol;
#[cfg(target_os = "linux")]
mod x11;

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};

use backend::{Backend, Point, Record};
use protocol::{Code, Error, Request, Result};

/// Writes one line to stdout. Answers and asynchronous events share it.
#[derive(Clone)]
pub struct Out(Arc<Mutex<std::io::Stdout>>);

impl Out {
    pub fn send(&self, value: &Value) {
        let mut out = self.0.lock().unwrap_or_else(|e| e.into_inner());
        // stdout closes when turno-browser goes away; the stdin loop then ends too.
        let _ = writeln!(out, "{value}").and_then(|()| out.flush());
    }
}

fn open_backend(out: Out) -> std::result::Result<Box<dyn Backend>, String> {
    match std::env::var("TURNO_INPUT_BACKEND").ok().as_deref() {
        Some("record") => Ok(Box::new(Record::default())),
        #[cfg(target_os = "linux")]
        None | Some("x11") => Ok(Box::new(x11::X11::open(out)?)),
        Some(other) => Err(format!("unknown backend {other:?}")),
        #[cfg(not(target_os = "linux"))]
        None => {
            let _ = out;
            Err(format!("no input backend for {} yet", std::env::consts::OS))
        }
    }
}

enum Input {
    Line(String),
    /// stdin closed: turno-browser is gone.
    End,
    /// SIGTERM or SIGINT.
    Signal(i32),
}

fn main() {
    let (tx, rx) = mpsc::channel();
    // First, before any thread starts, so that every thread inherits the blocked signals.
    #[cfg(unix)]
    forward_signals(tx.clone());
    let out = Out(Arc::new(Mutex::new(std::io::stdout())));
    let mut backend = match open_backend(out.clone()) {
        Ok(backend) => backend,
        Err(e) => {
            eprintln!("turno-input: {e}");
            std::process::exit(2);
        }
    };
    thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if tx.send(Input::Line(line)).is_err() {
                return;
            }
        }
        let _ = tx.send(Input::End);
    });
    let lock_dir = std::env::var_os("TURNO_INPUT_LOCK_DIR").map(PathBuf::from);
    let signal = loop {
        match rx.recv() {
            Ok(Input::Line(line)) if line.trim().is_empty() => {}
            Ok(Input::Line(line)) => {
                let (id, request) = protocol::parse(&line);
                let result = request.and_then(|r| handle(backend.as_mut(), lock_dir.as_deref(), r));
                out.send(&protocol::answer(id, result));
            }
            Ok(Input::Signal(signal)) => break Some(signal),
            Ok(Input::End) | Err(_) => break None,
        }
    };
    // Nothing stays held down, and the backend puts back what it changed when dropped.
    if let Err(e) = backend.release_all() {
        eprintln!("turno-input: release on exit failed: {}", e.message);
    }
    drop(backend);
    if let Some(signal) = signal {
        std::process::exit(128 + signal);
    }
}

/// Turns SIGTERM and SIGINT into an `Input::Signal`, so they end the helper through the same
/// cleanup as a closed stdin. The signals are blocked here and taken by one waiting thread.
#[cfg(unix)]
fn forward_signals(tx: mpsc::Sender<Input>) {
    // SAFETY: plain libc calls on a sigset_t this function owns, before any other thread exists.
    let set = unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, libc::SIGTERM);
        libc::sigaddset(&mut set, libc::SIGINT);
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        set
    };
    thread::spawn(move || {
        let mut signal = 0;
        // SAFETY: `set` lives in this thread and `signal` is a valid out pointer.
        if unsafe { libc::sigwait(&set, &mut signal) } == 0 {
            let _ = tx.send(Input::Signal(signal));
        }
    });
}

fn handle(
    backend: &mut dyn Backend,
    lock_dir: Option<&std::path::Path>,
    request: Request,
) -> Result<Value> {
    Ok(match request {
        Request::Hello => json!({
            "version": env!("CARGO_PKG_VERSION"),
            "platform": backend.platform(),
            "display": backend.display(),
            "wm": backend.wm()?,
            "grants": backend.grants(),
        }),
        Request::Post(args) => {
            let dir = lock_dir
                .ok_or_else(|| Error::new(Code::Helper, "TURNO_INPUT_LOCK_DIR is not set"))?;
            let _lock =
                lock::acquire(dir, &backend.display(), Duration::from_millis(args.wait_ms))?;
            json!({ "posted": backend.post(&args.events)? })
        }
        Request::Cursor => json!(backend.cursor()?),
        Request::WindowAt(p) => json!(backend.window_at(Point { x: p.x, y: p.y })?),
        Request::Frontmost => json!(backend.frontmost()?),
        Request::Watch(args) => {
            backend.watch(args.on)?;
            json!({})
        }
        Request::Confirm(args) => {
            json!(backend.confirm(
                &args.title,
                &args.message,
                Duration::from_millis(args.timeout_ms)
            )?)
        }
        Request::ReleaseAll => {
            backend.release_all()?;
            json!({})
        }
        Request::OpenSettings(args) => {
            backend.open_settings(args.pane)?;
            json!({})
        }
    })
}
