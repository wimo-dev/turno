import type { BrowserContext, Request, Route } from "patchright-core";
import { describe, expect, it } from "vitest";
import { type HostPattern, parseHostPattern } from "../src/policy.js";
import { NavigationGuard } from "../src/policy-guard.js";

/**
 * The guard's two ways of stopping a request, side by side without a browser: the route
 * (Firefox) and Chrome's `Fetch` interception must stop the same requests, for every form of
 * pattern `allowedDomains` takes and every kind of frame. Chrome's own frames are in
 * policy-chrome.test.ts.
 */

/** `hop`: a redirect's later hop in a tab, which Playwright never routes. */
type Frame = "main" | "frame" | "oopif" | "popup" | "hop" | "other-context";

/** What fails when the guard starts in Chrome; `quiet`: Chrome never announces the popup. */
type Mode = "ok" | "no-tab" | "no-targets" | "no-fetch" | "quiet";

/** The context the guard is installed on, through its route or through Chrome's interception. */
async function guarded(allowed: string[], chrome: boolean, mode: Mode = "ok") {
  const patterns = allowed.map((p) => parseHostPattern(p) as HostPattern);
  let routed: ((route: Route) => Promise<void>) | undefined;
  const on: Record<string, ((event: never) => void)[]> = {};
  const emit = (event: string, payload?: unknown) => {
    for (const f of on[event] ?? []) f(payload as never);
  };
  const sent: string[] = [];
  let detached = 0;
  const target = (targetId: string, type = "page", browserContextId = "C") => ({
    targetInfo: { targetId, type, browserContextId },
  });
  const cdp = {
    on: (event: string, f: (event: never) => void) => {
      on[event] ??= [];
      on[event].push(f);
    },
    detach: async () => {
      detached++;
    },
    send: async (method: string) => {
      if (method === "Target.getTargetInfo") return target("MAIN");
      if (method === "Target.setDiscoverTargets") {
        if (mode === "no-targets") throw new Error("Target.setDiscoverTargets failed");
        for (const t of [target("MAIN"), target("OOPIF", "iframe"), target("ELSEWHERE", "page", "D")])
          emit("Target.targetCreated", t);
      }
      if (method === "Fetch.enable" && mode === "no-fetch") throw new Error("Fetch.enable failed");
      sent.push(method);
      return {};
    },
  };
  const page = { on: () => {}, url: () => "about:blank", isClosed: () => false };
  let closed: (() => void) | undefined;
  const context = {
    browser: () =>
      chrome ? { browserType: () => ({ name: () => "chromium" }), newBrowserCDPSession: async () => cdp } : null,
    pages: () => (mode === "no-tab" ? [] : [page]),
    newCDPSession: async () => ({ ...cdp, detach: async () => {} }),
    route: async (_: string, f: (route: Route) => Promise<void>) => {
      routed = f;
    },
    on: () => {},
    once: (_: string, f: () => void) => {
      closed = f;
    },
  } as unknown as BrowserContext;
  const guard = await NavigationGuard.install(context, patterns);
  /** True when the request of `url` in a `frame` is stopped. */
  const stops = async (url: string, frame: Frame): Promise<boolean> => {
    if (!routed) {
      // Chrome announces a popup's page before its first request.
      if (frame === "popup" && mode !== "quiet") emit("Target.targetCreated", target("POPUP"));
      const frameId = {
        main: "MAIN",
        frame: "SAME-PROCESS",
        oopif: "OOPIF",
        popup: "POPUP",
        hop: "MAIN",
        "other-context": "ELSEWHERE",
      }[frame];
      const redirectedRequestId = frame === "hop" ? "0" : undefined;
      const before = sent.length;
      emit("Fetch.requestPaused", { requestId: "1", request: { url }, frameId, redirectedRequestId });
      await expect.poll(() => sent.length).toBe(before + 1);
      return sent.at(-1) === "Fetch.failRequest";
    }
    // Patchright continues a redirect's hops itself, before any route.
    if (frame === "hop") return false;
    let stopped: boolean | undefined;
    const request = {
      url: () => url,
      isNavigationRequest: () => true,
      frame: () => {
        if (frame === "popup") throw new Error("no frame yet");
        return { parentFrame: () => (frame === "main" ? null : {}), page: () => page };
      },
    } as unknown as Request;
    await routed({
      request: () => request,
      abort: async () => {
        stopped = true;
      },
      fallback: async () => {
        stopped = false;
      },
    } as unknown as Route);
    return stopped!;
  };
  return { stops, guard, routed: () => Boolean(routed), detached: () => detached, emit, close: () => closed?.() };
}

/** `allowedDomains`, a main frame's URL, and whether it is allowed. */
const TABLE: [string[], string, boolean][] = [
  [["example.com"], "https://example.com/a", true],
  [["example.com"], "http://example.com/", true],
  [["example.com"], "http://EXAMPLE.com/", true],
  [["example.com"], "http://example.com:8080/", false],
  [["example.com"], "https://www.example.com/", false],
  [["example.com"], "https://example.com.evil.test/", false],
  [["*.example.com"], "https://a.example.com/", true],
  [["*.example.com"], "https://b.a.example.com/", true],
  [["*.example.com"], "https://example.com/", false],
  [["localhost:*"], "http://localhost:1234/", true],
  [["localhost:*"], "https://localhost/", true],
  [["localhost:*"], "http://127.0.0.1:1234/", false],
  [["host.test:8443"], "https://host.test:8443/", true],
  [["host.test:8443"], "https://host.test/", false],
  [["host.test:443"], "https://host.test/", true],
  [["host.test:443"], "http://host.test/", false],
  [["[::1]:*"], "http://[::1]:9/", true],
  [["[::1]:*"], "http://[::2]:9/", false],
  [["bücher.example"], "https://xn--bcher-kva.example/", true],
  [["example.com", "other.test"], "https://other.test/", true],
  [["example.com"], "about:blank", true],
  [["example.com"], "about:srcdoc", true],
  [["example.com"], "about:version", false],
  [["example.com"], "blob:https://example.com/3f2a", true],
  [["example.com"], "blob:https://evil.test/3f2a", false],
  [["example.com"], "data:text/html,hi", false],
  [["example.com"], "file:///etc/hosts", false],
  [["example.com"], "chrome-error://chromewebdata/", true],
];

describe("the guard's route and its Chrome interception", () => {
  it("stop the same requests for every pattern form: a tab's first one, never a frame's or a hop's", async () => {
    const rows: string[] = [];
    for (const [allowed, url, ok] of TABLE)
      for (const frame of ["main", "popup", "frame", "oopif", "hop"] as const) {
        const route = await (await guarded(allowed, false)).stops(url, frame);
        const chrome = await (await guarded(allowed, true)).stops(url, frame);
        // A redirect's later hop goes on, and the commit check takes its tab back.
        const want = !ok && (frame === "main" || frame === "popup");
        rows.push(`${allowed.join(",")} ${url} ${frame}: route ${route}, chrome ${chrome}, want ${want}`);
      }
    expect(rows.filter((r) => !/route (\w+), chrome \1, want \1$/.test(r))).toEqual([]);
  });

  it("leaves another context's pages to it, and a page Chrome never announced is a frame", async () => {
    const { stops, guard, routed } = await guarded(["example.com"], true);
    expect(await stops("https://evil.test/", "other-context")).toBe(false);
    expect([guard.refuses("https://evil.test/"), guard.refuses("https://example.com/"), routed()]).toEqual([
      true,
      false,
      false,
    ]);
    expect(await (await guarded(["example.com"], true, "quiet")).stops("https://evil.test/", "popup")).toBe(false);
  });

  it("stops through its route when Chrome's interception cannot start, and lets go of its session", async () => {
    const out: Record<string, unknown> = {};
    for (const mode of ["no-tab", "no-targets", "no-fetch"] as const) {
      const { stops, routed, detached } = await guarded(["example.com"], true, mode);
      out[mode] = [routed(), await stops("https://evil.test/", "main"), detached()];
    }
    expect(out).toEqual({ "no-tab": [true, true, 0], "no-targets": [true, true, 1], "no-fetch": [true, true, 1] });
  });

  it("stops through its route once its Chrome session is gone, but not when its context closes", async () => {
    const gone = await guarded(["example.com"], true);
    gone.emit("close");
    await expect.poll(gone.routed).toBe(true);
    expect(await gone.stops("https://evil.test/", "main")).toBe(true);
    const closed = await guarded(["example.com"], true);
    closed.close();
    closed.emit("close");
    expect([closed.routed(), closed.detached()]).toEqual([false, 1]);
  });
});
