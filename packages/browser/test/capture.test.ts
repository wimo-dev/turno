import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { SESSION_BYTES, SessionCapture } from "../src/capture.js";

it("browser_capture's store drops what it kept and stops listening on stop and on a closed context", () => {
  // A relaunch closes the old context too: the close listener is what ends a capture then.
  for (const end of ["stop", "close"]) {
    const ctx = new EventEmitter();
    const capture = new SessionCapture(ctx as never, () => true, false);
    const frame = { page: () => ({ mainFrame: () => frame }) };
    ctx.emit("request", {
      frame: () => frame,
      url: () => "http://a.test/",
      method: () => "GET",
      resourceType: () => "xhr",
    });
    expect(capture.list()).toEqual(["1. [GET] http://a.test/ => no answer yet (xhr)"]);
    end === "stop" ? capture.stop() : ctx.emit("close");
    expect(capture.list()).toEqual(["No request recorded yet."]);
    expect(ctx.eventNames()).toEqual([]);
  }
});

it("browser_capture keeps 32 MB of bodies a session, the newest whatever its entry's age, and frees them on stop", async () => {
  const ctx = new EventEmitter();
  const capture = new SessionCapture(ctx as never, () => true, false, true);
  const frame = { page: () => ({ mainFrame: () => frame }) };
  const body = Buffer.alloc(256 * 1024, "a");
  const request = (n: number) => ({
    frame: () => frame,
    url: () => `http://a.test/${n}`,
    method: () => "GET",
    resourceType: () => "xhr",
    postDataBuffer: () => null,
    response: async () => ({ headers: () => ({ "content-type": "text/plain" }), body: async () => body }),
  });
  const answered = () => new Promise((r) => setImmediate(r));
  const slow = request(0);
  ctx.emit("request", slow); // the oldest entry, answered last
  for (let n = 1; n <= 128; n++) {
    const r = request(n);
    ctx.emit("request", r);
    ctx.emit("requestfinished", r);
  }
  await answered();
  expect(capture.held).toBe(SESSION_BYTES); // 128 bodies of 256 KB
  ctx.emit("requestfinished", slow); // one past 32 MB: the oldest other body goes
  await answered();
  expect(capture.held).toBe(SESSION_BYTES);
  expect([1, 2, 3].map((n) => capture.get(n)[4]?.slice(0, 5))).toEqual(["aaaaa", "[body", "aaaaa"]);
  capture.stop();
  expect(capture.held).toBe(0);
});
