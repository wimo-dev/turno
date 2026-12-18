//! The wire protocol, on the record backend: it posts nothing, so this runs on any machine.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use serde_json::{Value, json};

struct Helper {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    lock_dir: std::path::PathBuf,
}

impl Helper {
    fn start(name: &str) -> Helper {
        let lock_dir = std::env::temp_dir().join(format!(
            "turno-input-protocol-{}-{name}",
            std::process::id()
        ));
        let mut child = Command::new(env!("CARGO_BIN_EXE_turno-input"))
            .env("TURNO_INPUT_BACKEND", "record")
            .env("TURNO_INPUT_LOCK_DIR", &lock_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start turno-input");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Helper {
            child,
            stdin,
            stdout,
            lock_dir,
        }
    }

    fn send_line(&mut self, line: &str) -> Value {
        writeln!(self.stdin, "{line}").unwrap();
        self.stdin.flush().unwrap();
        let mut answer = String::new();
        self.stdout.read_line(&mut answer).unwrap();
        serde_json::from_str(&answer)
            .unwrap_or_else(|e| panic!("answer {answer:?} is not JSON: {e}"))
    }

    fn send_bytes(&mut self, line: &[u8]) -> Value {
        self.stdin.write_all(line).unwrap();
        self.stdin.write_all(b"\n").unwrap();
        self.stdin.flush().unwrap();
        let mut answer = String::new();
        self.stdout.read_line(&mut answer).unwrap();
        serde_json::from_str(&answer)
            .unwrap_or_else(|e| panic!("answer {answer:?} is not JSON: {e}"))
    }

    fn send(&mut self, request: Value) -> Value {
        self.send_line(&request.to_string())
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.lock_dir);
    }
}

#[test]
fn hello_reports_the_version_and_platform() {
    let mut helper = Helper::start("hello");
    let answer = helper.send(json!({ "id": 1, "op": "hello" }));
    assert_eq!(answer["id"], 1);
    assert_eq!(answer["ok"], true);
    assert_eq!(answer["result"]["version"], env!("CARGO_PKG_VERSION"));
    assert!(answer["result"]["platform"].is_string());
    assert!(answer["result"]["wm"].is_boolean());
}

#[test]
fn post_counts_the_events() {
    let mut helper = Helper::start("post");
    let answer = helper.send(json!({ "id": 2, "op": "post", "events": [
        { "type": "move", "x": 10, "y": 20 },
        { "type": "down", "button": "left" },
        { "type": "up", "button": "left" },
    ] }));
    assert_eq!(
        answer,
        json!({ "id": 2, "ok": true, "result": { "posted": 3 } })
    );
}

#[test]
fn refuses_an_unknown_op_and_a_key_outside_the_allowlist() {
    let mut helper = Helper::start("refuse");
    let answer = helper.send(json!({ "id": 3, "op": "launch" }));
    assert_eq!(answer["id"], 3);
    assert_eq!(answer["ok"], false);
    assert_eq!(answer["code"], "INPUT_REFUSED");

    let answer = helper.send(json!({ "id": 4, "op": "post", "events": [{ "type": "key", "key": "Meta", "down": true }] }));
    assert_eq!(answer["id"], 4);
    assert_eq!(answer["code"], "INPUT_REFUSED");
}

#[test]
fn a_malformed_or_non_utf8_line_is_refused_and_reading_goes_on() {
    let mut helper = Helper::start("malformed");
    let answer = helper.send_line("{ not json");
    assert_eq!(answer["id"], Value::Null);
    assert_eq!(answer["ok"], false);
    assert_eq!(answer["code"], "INPUT_REFUSED");

    let answer = helper.send_bytes(b"\xff\xfe");
    assert_eq!(answer["id"], Value::Null);
    assert_eq!(answer["code"], "INPUT_REFUSED");

    let answer = helper.send(json!({ "id": 5, "op": "hello" }));
    assert_eq!(answer["ok"], true);
}
