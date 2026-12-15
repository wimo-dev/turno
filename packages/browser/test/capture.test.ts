import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { SERVER_BYTES, SESSION_BYTES, SessionCapture, youngBytes } from "../src/capture.js";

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

it("browser_capture reads no body past the server's 128 MB, nor while the heap is past 75 % of its old generation", async () => {
  const ctx = new EventEmitter();
  let server = SERVER_BYTES;
  let used = 0;
  const heap = () => ({ used_heap_size: used, heap_size_limit: 192 * 1024 * 1024 + 100 }); // an old generation of 100
  const capture = new SessionCapture(
    ctx as never,
    () => true,
    false,
    true,
    () => server,
    heap,
  );
  const frame = { page: () => ({ mainFrame: () => frame, url: () => "http://a.test/" }) };
  const post = async () => {
    ctx.emit("request", {
      frame: () => frame,
      url: () => "http://a.test/",
      method: () => "POST",
      resourceType: () => "xhr",
      postDataBuffer: () => Buffer.from("q=1"),
      allHeaders: async () => ({ "content-type": "text/plain" }),
    });
    await new Promise((r) => setImmediate(r)); // its headers read, the body is kept or not
  };
  await post();
  server = 0;
  used = 76;
  await post();
  used = 75;
  await post();
  expect([1, 2, 3].map((n) => capture.get(n)[2])).toEqual([
    "[not read: the server's capture memory is full]",
    "[not read: the server is low on memory]",
    "q=1",
  ]);
  expect(capture.counts()).toBe("3 kept, 1 bodies not read: the server was low on memory");
});

it("browser_capture counts V8's young generation as its largest default, or three of a larger semi-space", () => {
  const young = (execArgv: string[], nodeOptions?: string) => youngBytes(execArgv, nodeOptions) / 1024 / 1024;
  expect(young([])).toBe(192);
  expect(young(["--max-semi-space-size=100"])).toBe(300);
  expect(young(["--max-semi-space-size=16", "--max-semi-space-size=128"])).toBe(384);
  expect(young(["--max_semi_space_size=128"])).toBe(384);
  expect(young(["-max-semi-space-size=+128"])).toBe(384);
  expect(young(["--max_semi-space_size", "128"])).toBe(192);
  expect(young(["--max-semi-space-size=128"], "--max-semi-space-size=16")).toBe(384);
  expect(young(["--max-semi-space-size=16"], "--max_semi_space_size=128")).toBe(192);
  expect(young([], "--max-semi-space-size=16 --max_semi_space_size=128")).toBe(384);
});

it("browser_capture withholds a body naming a credential field, in a form, JSON or multipart, and one a held tab sends", async () => {
  const ctx = new EventEmitter();
  const held = new Set<unknown>();
  const capture = new SessionCapture(
    ctx as never,
    () => true,
    false,
    true,
    () => 0,
    undefined,
    (p) => held.has(p),
  );
  const page = { mainFrame: () => frame, url: () => "http://a.test/" };
  const frame = { page: () => page };
  const post = (body: string) =>
    ctx.emit("request", {
      frame: () => frame,
      url: () => "http://a.test/",
      method: () => "POST",
      resourceType: () => "xhr",
      postDataBuffer: () => Buffer.from(body),
      allHeaders: async () => ({ "content-type": "text/plain" }),
    });
  for (const body of ["user=a&password=x", '{"q":{"otp":"1"}}', 'form-data; name="pwd"', "q=1&page=2", '{"q":"a"}'])
    post(body);
  held.add(page); // a tab the vault guard held: every body it sends
  post("q=1");
  await new Promise((r) => setImmediate(r)); // their headers read
  const withheld = "[withheld: sign-in]";
  expect([1, 2, 3, 4, 5, 6].map((n) => capture.get(n)[2])).toEqual([
    withheld,
    withheld,
    withheld,
    "q=1&page=2",
    '{"q":"a"}',
    withheld,
  ]);
});
