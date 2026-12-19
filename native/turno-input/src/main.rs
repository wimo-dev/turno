//! turno-input: posts OS input events and watches the person's input for turno-browser.
//! It reads one JSON request per line on stdin and answers on stdout; logs go to stderr.

mod backend;
mod lock;
#[cfg(target_os = "macos")]
mod macos;
mod protocol;
#[cfg(target_os = "linux")]
mod x11;

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, mpsc};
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
        #[cfg(target_os = "macos")]
        None | Some("macos") => Ok(Box::new(macos::Mac::open(out)?)),
        Some(other) => Err(format!("unknown backend {other:?}")),
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        None => {
            let _ = out;
            Err(format!("no input backend for {} yet", std::env::consts::OS))
        }
    }
}

enum Input {
    Line(String),
    /// A line that is not UTF-8.
    NotText,
    /// stdin closed: turno-browser is gone.
    End,
    ReadError(std::io::Error),
    /// SIGTERM, SIGINT or SIGHUP.
    Signal(i32),
}

/// The backend's stopper, for the signal thread, which starts before the backend opens.
type Stopper = Arc<OnceLock<Box<dyn Fn() + Send + Sync>>>;

fn main() {
    let (tx, rx) = mpsc::channel();
    let stopper: Stopper = Arc::default();
    // First, before any thread starts, so that every thread inherits the blocked signals.
    #[cfg(unix)]
    forward_signals(tx.clone(), Arc::clone(&stopper));
    // AppKit and the keyboard layout calls need the main thread: on macOS it runs the main run
    // loop, and the requests are served on a thread of their own. A panic there still unwinds
    // through the backend's cleanup before the exit.
    #[cfg(target_os = "macos")]
    {
        thread::spawn(move || {
            let serve = std::panic::AssertUnwindSafe(|| serve(tx, rx, stopper));
            std::process::exit(std::panic::catch_unwind(serve).unwrap_or(101));
        });
        macos::run_main_loop();
    }
    #[cfg(not(target_os = "macos"))]
    std::process::exit(serve(tx, rx, stopper));
}

/// Answers requests until stdin closes or a signal comes, and returns the exit code.
fn serve(tx: mpsc::Sender<Input>, rx: mpsc::Receiver<Input>, stopper: Stopper) -> i32 {
    let out = Out(Arc::new(Mutex::new(std::io::stdout())));
    let mut backend = match open_backend(out.clone()) {
        Ok(backend) => backend,
        Err(e) => {
            eprintln!("turno-input: {e}");
            return 2;
        }
    };
    let _ = stopper.set(backend.stopper());
    thread::spawn(move || read_lines(tx));
    let lock_dir = std::env::var_os("TURNO_INPUT_LOCK_DIR").map(PathBuf::from);
    let code = loop {
        match rx.recv() {
            Ok(Input::Line(line)) if line.trim().is_empty() => {}
            Ok(Input::Line(line)) => {
                let (id, request) = protocol::parse(&line);
                let result = request.and_then(|r| handle(backend.as_mut(), lock_dir.as_deref(), r));
                out.send(&protocol::answer(id, result));
            }
            Ok(Input::NotText) => {
                let refused = Error::new(Code::Refused, "the line is not UTF-8");
                out.send(&protocol::answer(None, Err(refused)));
            }
            Ok(Input::Signal(signal)) => break 128 + signal,
            Ok(Input::ReadError(e)) => {
                eprintln!("turno-input: cannot read stdin: {e}");
                break 1;
            }
            Ok(Input::End) | Err(_) => break 0,
        }
    };
    // Dropping the backend releases what is held and puts back what it changed.
    drop(backend);
    code
}

fn read_lines(tx: mpsc::Sender<Input>) {
    let mut stdin = std::io::stdin().lock();
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let input = match stdin.read_until(b'\n', &mut buf) {
            Ok(0) => Input::End,
            Ok(_) => match std::str::from_utf8(&buf) {
                Ok(line) => Input::Line(line.trim_end_matches(['\n', '\r']).to_string()),
                Err(_) => Input::NotText,
            },
            Err(e) => Input::ReadError(e),
        };
        let last = matches!(input, Input::End | Input::ReadError(_));
        if tx.send(input).is_err() || last {
            return;
        }
    }
}

/// Turns SIGTERM, SIGINT and SIGHUP into an `Input::Signal`, so they end the helper through
/// the same cleanup as a closed stdin, after stopping a post in progress. The signals are
/// blocked here and taken by one waiting thread.
#[cfg(unix)]
fn forward_signals(tx: mpsc::Sender<Input>, stopper: Stopper) {
    // SAFETY: plain libc calls on a sigset_t this function owns, before any other thread exists.
    let set = unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, libc::SIGTERM);
        libc::sigaddset(&mut set, libc::SIGINT);
        libc::sigaddset(&mut set, libc::SIGHUP);
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        set
    };
    thread::spawn(move || {
        let mut signal = 0;
        // SAFETY: `set` lives in this thread and `signal` is a valid out pointer.
        if unsafe { libc::sigwait(&set, &mut signal) } == 0 {
            if let Some(stop) = stopper.get() {
                stop();
            }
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
            // From here on the person's input stops this post, the lock wait included.
            backend.arm()?;
            let dir = lock_dir
                .ok_or_else(|| Error::new(Code::Helper, "TURNO_INPUT_LOCK_DIR is not set"))?;
            let display = backend.display();
            let wait = Duration::from_millis(args.wait_ms);
            let _lock = lock::acquire(dir, &display, wait, &|| backend.check_stop())?;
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
