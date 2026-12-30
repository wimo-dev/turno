import { describe, expect, it, vi } from "vitest";
import { type CdpMessage, CdpMux, type CdpTransport } from "../src/cdp-mux.js";

/** A pipe transport with Patchright's connection on it, and Chrome played by the test. */
function fake() {
  const sent: CdpMessage[] = [];
  const patchright: CdpMessage[] = [];
  let closedWith: string | undefined;
  const transport: CdpTransport = {
    send: (m) => sent.push(structuredClone(m)),
    onmessage: (m) => patchright.push(m),
    onclose: (r) => {
      closedWith = r ?? "closed";
    },
  };
  const chrome = (m: CdpMessage) => transport.onmessage?.(m);
  return { transport, sent, patchright, chrome, closed: () => closedWith };
}

async function attached(f: ReturnType<typeof fake>, mux: CdpMux) {
  const got: CdpMessage[] = [];
  const ends: string[] = [];
  const pending = mux.attach(
    (m) => got.push(m),
    (r) => ends.push(r),
  );
  const req = f.sent.at(-1)!;
  f.chrome({ id: req.id, result: { sessionId: "B1" } });
  const client = await pending;
  return { client, got, ends, req };
}

describe("cdp-mux", () => {
  it("detaches a browser session once when Chrome confirms after the attach timed out", async () => {
    vi.useFakeTimers();
    try {
      const f = fake();
      const mux = CdpMux.install(f.transport);
      const attaching = mux.attach(vi.fn(), vi.fn());
      const rejected = expect(attaching).rejects.toThrow("Chrome did not answer.");
      const reply = { id: f.sent[0]?.id, result: { sessionId: "late" } };
      setTimeout(() => f.chrome(reply), 2_100);
      await vi.advanceTimersByTimeAsync(2_000);
      await rejected;
      expect(f.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(100);
      f.chrome(reply);
      expect(f.sent).toEqual([
        { id: expect.any(Number), method: "Target.attachToBrowserTarget" },
        { id: expect.any(Number), method: "Target.detachFromTarget", params: { sessionId: "late" } },
      ]);
      expect(mux.clientCount).toBe(0);
      expect(f.patchright).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts commands only through sessions the multiplexer can check", async () => {
    const f = fake();
    const { client, got } = await attached(f, CdpMux.install(f.transport, { guardContexts: true }));
    const sent = f.sent.length;
    for (const method of ["Target.sendMessageToTarget", "Target.exposeDevToolsProtocol", "Target.createBrowserContext"])
      client.send({ id: got.length + 1, method });
    expect(f.sent).toHaveLength(sent);
    expect(got).toHaveLength(3);
    expect(got.every((message) => message.error?.code === -32000)).toBe(true);
  });

  it("holds a target reply until the pin is ready and releases a late one after two seconds", async () => {
    vi.useFakeTimers();
    try {
      const f = fake();
      let pinned!: () => void;
      const waits: boolean[] = [];
      const mux = CdpMux.install(f.transport, {
        readyTarget: (target) =>
          target === "early"
            ? new Promise<void>((r) => {
                pinned = r;
              })
            : new Promise(() => {}),
        onPinWait: (_ms, late) => waits.push(late),
      });
      const { client, got } = await attached(f, mux);
      client.send({ id: 1, method: "Target.createTarget" });
      f.chrome({ sessionId: "B1", id: 1, result: { targetId: "early" } });
      expect(got).toEqual([]);
      pinned();
      await vi.advanceTimersByTimeAsync(0);
      expect(got).toEqual([{ id: 1, result: { targetId: "early" } }]);
      client.send({ id: 2, method: "Target.createTarget" });
      f.chrome({ sessionId: "B1", id: 2, result: { targetId: "late" } });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(got).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(got.at(-1)).toEqual({ id: 2, result: { targetId: "late" } });
      expect(waits).toEqual([false, true]);
      expect(client.counts().named.pin_late).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a browser session with an id Patchright never uses, and keeps its reply from Patchright", async () => {
    const f = fake();
    const mux = CdpMux.install(f.transport);
    const { client, req } = await attached(f, mux);
    expect(req.method).toBe("Target.attachToBrowserTarget");
    expect(req.id).toBeLessThan(-9999);
    expect(req.sessionId).toBeUndefined();
    expect(client.sessionId).toBe("B1");
    expect(f.patchright).toEqual([]);
  });

  it("sends a client's root message on its browser session and takes the session off the reply", async () => {
    const f = fake();
    const { client, got } = await attached(f, CdpMux.install(f.transport));
    client.send({ id: 1, method: "Target.getTargets" });
    expect(f.sent.at(-1)).toEqual({ id: 1, method: "Target.getTargets", sessionId: "B1" });
    f.chrome({ id: 1, sessionId: "B1", result: { targetInfos: [] } });
    f.chrome({ sessionId: "B1", method: "Target.targetCreated", params: { targetInfo: {} } });
    expect(got).toEqual([
      { id: 1, result: { targetInfos: [] } },
      { method: "Target.targetCreated", params: { targetInfo: {} } },
    ]);
    expect(f.patchright).toEqual([]);
  });

  it("follows sessions attached from the client's (event and reply) and gives them to it only", async () => {
    const f = fake();
    const { client, got } = await attached(f, CdpMux.install(f.transport));
    f.chrome({ sessionId: "B1", method: "Target.attachedToTarget", params: { sessionId: "P1", targetInfo: {} } });
    client.send({ id: 2, method: "Target.attachToTarget", params: { targetId: "T", flatten: true } });
    f.chrome({ id: 2, sessionId: "B1", result: { sessionId: "P2" } });
    f.chrome({ sessionId: "P1", method: "Page.loadEventFired", params: {} });
    f.chrome({ sessionId: "P2", id: 7, result: {} });
    // A session attached from a client page (an iframe, a worker) is the client's too.
    f.chrome({ sessionId: "P1", method: "Target.attachedToTarget", params: { sessionId: "W1", targetInfo: {} } });
    f.chrome({ sessionId: "W1", method: "Runtime.consoleAPICalled", params: {} });
    expect(got.map((m) => m.sessionId)).toEqual([undefined, undefined, "P1", "P2", "P1", "W1"]);
    expect(f.patchright).toEqual([]);
  });

  it("gives Patchright its own messages unchanged and never shows them to a client", async () => {
    const f = fake();
    const { got } = await attached(f, CdpMux.install(f.transport));
    const own = [
      { id: 5, result: {} },
      { method: "Target.attachedToTarget", params: { sessionId: "X", targetInfo: { type: "page" } } },
      { sessionId: "X", method: "Page.frameNavigated", params: {} },
      { sessionId: "X", id: 6, result: {} },
    ];
    for (const m of own) f.chrome(m);
    expect(f.patchright).toEqual(own);
    expect(got).toEqual([]);
  });

  it("answers a message on a session the client does not own itself, with Chrome's error, and sends nothing", async () => {
    const f = fake();
    const { client, got } = await attached(f, CdpMux.install(f.transport));
    const before = f.sent.length;
    client.send({ id: 3, sessionId: "X", method: "Runtime.evaluate", params: { expression: "1" } });
    client.send({ id: 4, method: "Target.detachFromTarget", params: { sessionId: "X" } }); // goes to Chrome, which refuses a session that is not its caller's
    expect(f.sent.length).toBe(before + 1);
    expect(got[0]).toEqual({
      id: 3,
      sessionId: "X",
      error: { code: -32001, message: "Session with given id not found." },
    });
    expect(client.counts().refused).toBe(1);
  });

  it("refuses a message without an integer id or a method", async () => {
    const f = fake();
    const { client, got } = await attached(f, CdpMux.install(f.transport));
    client.send({ method: "Page.enable" } as CdpMessage);
    expect(got[0]?.error?.code).toBe(-32600);
  });

  it("detaches the client's browser session on its own id and drops what its sessions send until Chrome answers", async () => {
    const f = fake();
    const mux = CdpMux.install(f.transport);
    const { client, got, ends } = await attached(f, mux);
    f.chrome({ sessionId: "B1", method: "Target.attachedToTarget", params: { sessionId: "P1", targetInfo: {} } });
    const done = client.detach();
    const req = f.sent.at(-1)!;
    expect(req).toMatchObject({ method: "Target.detachFromTarget", params: { sessionId: "B1" } });
    expect(req.id).toBeLessThan(-9999);
    f.chrome({ sessionId: "P1", method: "Page.frameNavigated", params: {} });
    f.chrome({ sessionId: "B1", method: "Target.targetDestroyed", params: {} });
    expect(mux.leftCount).toBe(2);
    f.chrome({ id: req.id, result: {} });
    await done;
    expect(mux.leftCount).toBe(0);
    expect(got.length).toBe(1);
    expect(f.patchright).toEqual([]);
    expect(ends).toEqual(["detached"]);
    client.send({ id: 9, method: "Browser.getVersion" });
    expect(f.sent.at(-1)).toBe(req);
  });

  it("holds nothing as left once clients come and go", async () => {
    const f = fake();
    const mux = CdpMux.install(f.transport);
    for (let i = 0; i < 3; i++) {
      const { client } = await attached(f, mux);
      f.chrome({ sessionId: "B1", method: "Target.attachedToTarget", params: { sessionId: `P${i}`, targetInfo: {} } });
      const done = client.detach();
      f.chrome({ id: f.sent.at(-1)!.id, result: {} });
      await done;
    }
    // A child that Chrome itself detached is never held, and neither is a browser session Chrome ended.
    const { client } = await attached(f, mux);
    f.chrome({ sessionId: "B1", method: "Target.attachedToTarget", params: { sessionId: "C1", targetInfo: {} } });
    f.chrome({ sessionId: "B1", method: "Target.detachedFromTarget", params: { sessionId: "C1" } });
    f.chrome({ sessionId: "B1", method: "Target.attachedToTarget", params: { sessionId: "C2", targetInfo: {} } });
    f.chrome({ method: "Target.detachedFromTarget", params: { sessionId: "B1" } });
    expect(client.counts().out).toBe(3);
    expect(mux.leftCount).toBe(0);
    expect(mux.clientCount).toBe(0);
  });

  it("never reuses an id of its own", async () => {
    const f = fake();
    const mux = CdpMux.install(f.transport);
    for (let i = 0; i < 3; i++)
      void mux.attach(
        () => {},
        () => {},
      );
    const ids = f.sent.map((m) => m.id);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toBeLessThan(-9999);
  });

  it("closes every client when the pipe closes, then lets Patchright's connection close", async () => {
    const f = fake();
    const { ends } = await attached(f, CdpMux.install(f.transport));
    f.transport.onclose?.("gone");
    expect(ends).toEqual(["chrome_closed"]);
    expect(f.closed()).toBe("gone");
  });

  it("ends a client whose browser session Chrome detached, and still tells Patchright", async () => {
    const f = fake();
    const { ends } = await attached(f, CdpMux.install(f.transport));
    const event = { method: "Target.detachedFromTarget", params: { sessionId: "B1" } };
    f.chrome(event);
    expect(ends).toEqual(["detached_by_chrome"]);
    expect(f.patchright).toEqual([event]);
  });

  it("refuses loading or removing an extension unless allowed, and sends nothing", async () => {
    const f = fake();
    const { client, got } = await attached(f, CdpMux.install(f.transport));
    const before = f.sent.length;
    client.send({ id: 1, method: "Extensions.loadUnpacked", params: { path: "/tmp/x" } });
    client.send({ id: 2, method: "Extensions.uninstall", params: { id: "abc" } });
    expect(f.sent.length).toBe(before);
    expect(got).toEqual([
      { id: 1, error: { code: -32000, message: "Extensions.loadUnpacked is not allowed on this endpoint." } },
      { id: 2, error: { code: -32000, message: "Extensions.uninstall is not allowed on this endpoint." } },
    ]);
    expect(client.counts()).toMatchObject({
      in: 0,
      refused: 2,
      named: { "Extensions.loadUnpacked": 1, "Extensions.uninstall": 1 },
    });
    expect(client.extensionIds()).toEqual([]);
  });

  it("keeps the ids of the extensions a client loaded while allowed, until it removes them or leaves", async () => {
    const f = fake();
    const mux = CdpMux.install(f.transport, { allowExtensionLoading: true });
    const { client } = await attached(f, mux);
    client.send({ id: 1, method: "Extensions.loadUnpacked", params: { path: "/tmp/a" } });
    client.send({ id: 2, method: "Extensions.loadUnpacked", params: { path: "/tmp/b" } });
    client.send({ id: 3, method: "Extensions.loadUnpacked", params: { path: "/tmp/c" } });
    expect(f.sent.at(-1)).toMatchObject({ id: 3, sessionId: "B1", method: "Extensions.loadUnpacked" });
    f.chrome({ id: 1, sessionId: "B1", result: { id: "aaa" } });
    f.chrome({ id: 2, sessionId: "B1", result: { id: "bbb" } });
    f.chrome({ id: 3, sessionId: "B1", error: { code: -32000, message: "Manifest file is missing or unreadable" } });
    expect(client.extensionIds()).toEqual(["aaa", "bbb"]);
    client.send({ id: 4, method: "Extensions.uninstall", params: { id: "aaa" } });
    client.send({ id: 5, method: "Extensions.uninstall", params: { id: "bbb" } });
    f.chrome({ id: 4, sessionId: "B1", result: {} });
    f.chrome({ id: 5, sessionId: "B1", error: { code: -32000, message: "no such extension" } });
    expect(client.extensionIds()).toEqual(["bbb"]);
    const done = client.detach();
    f.chrome({ id: f.sent.at(-1)!.id, result: {} });
    await done;
    expect(client.extensionIds()).toEqual([]);
  });

  it("does not take an extension id from a reply to another method", async () => {
    const f = fake();
    const { client } = await attached(f, CdpMux.install(f.transport, { allowExtensionLoading: true }));
    client.send({ id: 1, method: "Target.createTarget", params: { url: "about:blank" } });
    f.chrome({ id: 1, sessionId: "B1", result: { id: "zzz", targetId: "T" } });
    expect(client.extensionIds()).toEqual([]);
  });

  it("counts what the client sends by domain and for the named methods, never parameters", async () => {
    const f = fake();
    const { client } = await attached(f, CdpMux.install(f.transport));
    client.send({ id: 1, method: "Runtime.evaluate", params: { expression: "document.cookie" } });
    client.send({ id: 2, method: "Page.navigate", params: { url: "https://example.com" } });
    f.chrome({ id: 1, sessionId: "B1", result: {} });
    expect(client.counts()).toEqual({
      in: 2,
      out: 1,
      domains: { Runtime: 1, Page: 1 },
      named: { "Runtime.evaluate": 1 },
      refused: 0,
    });
    expect(JSON.stringify(client.counts())).not.toContain("example.com");
  });
});
