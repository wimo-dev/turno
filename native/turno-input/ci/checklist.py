"""The macOS checklist of MANUAL.md, run against the real helper on a GitHub-hosted runner.

    python3 -I checklist.py <turno-input> <checklist tool> <work dir>

It posts real input, so it refuses to run anywhere but a GitHub-hosted runner. On any failure
it asks the helper to release what it holds, closes it (which releases again) and exits 1.
"""

import json
import os
import queue
import subprocess
import sys
import threading
import time

if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
    sys.exit("checklist: refusing, this posts real input and runs only on a GitHub-hosted runner")

HELPER, TOOL, WORK = sys.argv[1:4]
STATE = os.path.join(WORK, "window.json")
# Keycodes are positions: 53 is Escape and 36 Return on every layout.
ESCAPE, RETURN = 53, 36


class Helper:
    def __init__(self):
        env = {"PATH": "/usr/bin:/bin", "TURNO_INPUT_LOCK_DIR": os.path.join(WORK, "locks")}
        self.proc = subprocess.Popen(
            [HELPER], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env
        )
        self.answers = {}
        self.events = queue.Queue()
        self.cond = threading.Condition()
        self.next_id = 0
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            message = json.loads(line)
            if "event" in message:
                self.events.put(message)
                continue
            with self.cond:
                self.answers[message["id"]] = message
                self.cond.notify_all()

    def send(self, op, **args):
        self.next_id += 1
        self.proc.stdin.write(json.dumps({"id": self.next_id, "op": op, **args}) + "\n")
        self.proc.stdin.flush()
        return self.next_id

    def wait(self, id, timeout=30):
        with self.cond:
            if not self.cond.wait_for(lambda: id in self.answers, timeout):
                raise AssertionError(f"no answer to request {id} within {timeout} s")
            return self.answers.pop(id)

    def call(self, op, **args):
        answer = self.wait(self.send(op, **args))
        if not answer["ok"]:
            raise AssertionError(f"{op} failed: {answer}")
        return answer["result"]

    def event(self, name, timeout=5):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                event = self.events.get(timeout=max(0.0, deadline - time.monotonic()))
            except queue.Empty:
                break
            if event["event"] == name:
                return event
        raise AssertionError(f"no {name} event within {timeout} s")

    def drain(self):
        while not self.events.empty():
            self.events.get()


def state():
    with open(STATE) as f:
        return json.load(f)


def until(what, check, timeout=5):
    deadline = time.monotonic() + timeout
    while True:
        value = check()
        if value:
            return value
        if time.monotonic() > deadline:
            raise AssertionError(f"{what}: not within {timeout} s")
        time.sleep(0.1)


def tool(*args):
    subprocess.run([TOOL, *map(str, args)], check=True)


def later(seconds, *args):
    timer = threading.Timer(seconds, tool, args)
    timer.start()
    return timer


def check(name, fn):
    print(f"== {name}", flush=True)
    fn()
    print(f"ok {name}", flush=True)


window = subprocess.Popen([TOOL, "window", STATE], stdout=subprocess.PIPE, text=True)
ready = json.loads(window.stdout.readline())
pid = ready["pid"]
x, y = round(ready["x"] + 40), round(ready["y"] + 40)
helper = Helper()


def hello():
    result = helper.call("hello")
    assert result["platform"] == "darwin", result
    assert result["grants"] == {"accessibility": True, "inputMonitoring": True}, result
    assert result["wm"] is True and result["display"] == "console", result


def frontmost_and_window():
    until("the window comes to the front", lambda: helper.call("frontmost")["pid"] == pid)
    found = helper.call("windowAt", x=x, y=y)
    assert found and found["pid"] == pid, found


def click():
    before = len(state()["downs"])
    moves = [{"type": "move", "x": x - 30 + i, "y": y} for i in range(0, 31, 3)]
    events = moves + [{"type": "down", "button": "left"}, {"type": "up", "button": "left"}]
    assert helper.call("post", events=events)["posted"] == len(events)
    downs = until("the click reaches the window", lambda: state()["downs"][before:])
    assert len(downs) == 1, downs
    assert abs(downs[0][0] - x) <= 2 and abs(downs[0][1] - y) <= 2, (downs, x, y)
    assert helper.call("cursor") == {"x": x, "y": y}


def typing():
    text = "ñ¿@á"
    events = [{"type": "char", "ch": ch} for ch in text]
    helper.call("post", events=events)
    until("the text arrives", lambda: state()["text"].endswith(text))


def takeover(source):
    def run():
        helper.call("watch", on=True)
        helper.drain()
        moves = []
        for i in range(60):
            moves += [{"type": "move", "x": x + i, "y": y + 20}, {"type": "sleep", "ms": 50}]
        id = helper.send("post", events=moves)
        timer = later(0.5, "move", x + 200, y + 100, source)
        answer = helper.wait(id)
        timer.join()
        assert not answer["ok"] and answer["code"] == "INPUT_TAKEN_OVER", answer
        assert "took over" in answer["message"], answer
        assert helper.event("user-input")["kind"] == "mouse"
        helper.call("watch", on=False)

    return run


def double_escape():
    helper.drain()
    ups = state()["ups"]
    events = [
        {"type": "move", "x": x, "y": y},
        {"type": "down", "button": "left"},
        {"type": "sleep", "ms": 8000},
    ]
    id = helper.send("post", events=events)
    timer = later(0.8, "key", ESCAPE, 2)
    answer = helper.wait(id)
    timer.join()
    assert not answer["ok"] and answer["code"] == "INPUT_TAKEN_OVER", answer
    assert "double Escape" in answer["message"], answer
    helper.event("kill")
    until("the button goes up", lambda: state()["ups"] > ups)


def confirm_unanswered():
    result = helper.call("confirm", title="turno-input check", message="Nobody answers.", timeoutMs=1500)
    assert result["ok"] is False, result


def confirm_answered():
    timer = later(2, "key", RETURN)
    result = helper.call("confirm", title="turno-input check", message="Return answers.", timeoutMs=20000)
    timer.join()
    assert result["ok"] is True, result


def exits_clean():
    helper.proc.stdin.close()
    assert helper.proc.wait(timeout=10) == 0


try:
    check("hello and grants", hello)
    check("frontmost and windowAt", frontmost_and_window)
    check("a click at a point", click)
    check("typing ñ¿@á on the Latin American layout", typing)
    check("an untagged move from another process (private source) stops a post", takeover("private"))
    check("an untagged move from another process (HID source) stops a post", takeover("hid"))
    check("Escape twice stops a post and releases the button", double_escape)
    check("confirm with no answer is declined", confirm_unanswered)
    check("confirm answered with Return", confirm_answered)
    check("stdin closed ends the helper with 0", exits_clean)
except Exception as e:
    print(f"FAILED: {e!r}", flush=True)
    if helper.proc.poll() is None:
        try:
            helper.wait(helper.send("releaseAll"), timeout=5)
        except Exception:
            pass
        helper.proc.stdin.close()
        try:
            helper.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            helper.proc.kill()
    sys.exit(1)
finally:
    window.terminate()
print("checklist passed")
