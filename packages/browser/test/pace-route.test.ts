import { chmodSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { MAX_HOLD_MS } from "../src/pace-core.js";
import { PaceGate } from "../src/pace-gate.js";
import { sandbox } from "./helpers/sandbox.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaceRoute, paceLines, skewFor, tagSource } from "../src/pace-route.js";

// How the route pairs Chrome's news of a fetch with the request it saw, with both clocks and the
// order the two arrive in set by the test (pace-route-chrome.test.ts runs the route on a real Chrome).

/** The URL the agent's code runs under, as the route tags it. */
const TAG = /sourceURL=(.+)c\n/.exec(tagSource(""))![1]!;
const URL = "http://site.test/x";

type Pairing = {
  scripted(url: string, page: object): Promise<boolean>;
  tell(e: object): void;
  watched: WeakSet<object>;
  skewMs: number;
};

/** A route with `skewMs` (its default when undefined), and a page whose news it waits for. */
function pairing(skewMs?: number) {
  const context = { once: () => {} };
  const route = new PaceRoute(context as never, {} as never, () => undefined, undefined, undefined, skewMs);
  const inner = route as unknown as Pairing;
  const page = {};
  inner.watched.add(page);
  return { route: inner, page };
}

/** Chrome's news of a fetch to URL it began at `at` (epoch ms, Chrome's clock), by the agent's code or the page's. */
const news = (at: number, by: "agent" | "page") => ({
  wallTime: at / 1_000,
  type: "Fetch",
  request: { url: URL },
  initiator: { stack: { callFrames: [{ url: by === "agent" ? `${TAG}:2:7` : "http://site.test/" }] } },
});

/** Chrome stamps its news this many ms after this process's clock read as the route saw the request. */
const BEHIND = 15;

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the pace's route pairing Chrome's news with a request", () => {
  it.each(["request first", "news first"] as const)(
    "pairs the agent's request with its news while this process's clock runs 15 ms behind Chrome's (%s)",
    async (order) => {
      const { route, page } = pairing(20);
      const seen = Date.now();
      let mine: Promise<boolean>;
      if (order === "request first") {
        mine = route.scripted(URL, page);
        vi.advanceTimersByTime(3);
        route.tell(news(seen + BEHIND, "agent"));
      } else {
        route.tell(news(seen + BEHIND, "agent"));
        mine = route.scripted(URL, page);
      }
      expect(await mine).toBe(true);
    },
  );

  it("takes the same request as the page's own with 2 ms when the news comes after it", async () => {
    const { route, page } = pairing(2);
    const seen = Date.now();
    const mine = route.scripted(URL, page);
    route.tell(news(seen + BEHIND, "agent"));
    expect(await mine).toBe(false);
  });

  it("drops the news of a request it gave up on, 15 ms behind, so the agent's next is not the page's", async () => {
    const { route, page } = pairing(20);
    // The page's own: no news within the wait, so it counts as the page's.
    const lost = Date.now();
    const own = route.scripted(URL, page);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await own).toBe(false);
    // Its news comes late, stamped 15 ms after the route saw it: it is that request's, and dropped.
    await vi.advanceTimersByTimeAsync(500);
    route.tell(news(lost + BEHIND, "page"));
    // The agent's next request to the URL gets its own news, not the page's.
    const seen = Date.now();
    const mine = route.scripted(URL, page);
    route.tell(news(seen + BEHIND, "agent"));
    expect(await mine).toBe(true);
  });

  it("can give a later agent request's news to a page request Chrome never told of, within the margin", async () => {
    // Clocks in step. The page's request gets no news; the agent's, 10 ms later, gets news stamped
    // as it began. Within 20 ms the news goes to the oldest request waiting: the page's request
    // takes the agent's mark (the gap holds it), and the agent's, left with none, is the page's own.
    const outcome = async (skewMs: number) => {
      const { route, page } = pairing(skewMs);
      const t0 = Date.now();
      const own = route.scripted(URL, page);
      await vi.advanceTimersByTimeAsync(10);
      const mine = route.scripted(URL, page);
      route.tell(news(t0 + 10, "agent"));
      await vi.advanceTimersByTimeAsync(1_500);
      return { page: await own, agent: await mine };
    };
    expect(await outcome(20)).toEqual({ page: true, agent: false });
    expect(await outcome(2)).toEqual({ page: false, agent: true });
  });

  it("allows 20 ms on Windows and 2 ms elsewhere, and takes this system's by default", () => {
    expect([skewFor("win32"), skewFor("darwin"), skewFor("linux")]).toEqual([20, 2, 2]);
    expect(pairing().route.skewMs).toBe(skewFor(process.platform));
  });
});

function paced(home: string) {
  const gate = new PaceGate({ budgets: [{ match: "site.test/x/e", limit: 1, window: "3s" }] }, `${home}/pace.json`);
  const route = new PaceRoute({ once() {}, on() {}, off() {} } as never, gate, () => undefined);
  const times: number[] = [];
  const send = async () => {
    const request = { isNavigationRequest: () => false } as never;
    const { charged } = route as unknown as { charged: WeakMap<object, object> };
    charged.set(request, { agent: false, paid: [`${URL}/c`] });
    const go = () => void times.push(Date.now());
    expect(await route.charge(request, `${URL}/e`, go)).toBeUndefined();
  };
  return { gate, send, times };
}

it("spaces rewritten releases after a late first dispatch", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { gate, send, times } = paced(sb.home);
  const reserve = gate.reserve.bind(gate);
  vi.spyOn(gate, "reserve").mockImplementationOnce((...args) => {
    const slot = reserve(...args);
    vi.advanceTimersByTime(524);
    return slot;
  });
  await send();
  const second = send();
  await vi.advanceTimersByTimeAsync(3000);
  await second;
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(3000);
});

it("sleeps again when the timer wakes one millisecond early", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { send, times } = paced(sb.home);
  await send();
  const second = send();
  vi.setSystemTime(Date.now() - 1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(times).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await second;
  expect(times[1]! - times[0]!).toBe(3000);
});

it("charges an early wake against the original deadline", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { gate } = paced(sb.home);
  const route = new PaceRoute({ once() {}, on() {}, off() {} } as never, gate, () => undefined);
  const url = `${URL}/e`;
  gate.release(gate.reserve(url, false)!);
  const request = { isNavigationRequest: () => false } as never;
  const { charged } = route as unknown as { charged: WeakMap<object, object> };
  charged.set(request, { agent: false, paid: [], maxWaitMs: 3000 });
  const go = vi.fn();
  const second = route.charge(request, url, go);
  vi.setSystemTime(Date.now() - 1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await second).toMatch(/^PACE_LIMIT/);
  expect(go).not.toHaveBeenCalled();
});

function traffic(home: string, window = "10s", shared = "3s") {
  const gate = new PaceGate(
    {
      budgets: [
        { match: "site.test/*", limit: 1, window: shared },
        { match: "site.test/x/e", limit: 1, window },
        { match: "other.test", limit: 1, window: "3s" },
      ],
    },
    `${home}/pace.json`,
  );
  const caller = vi.fn<() => string | undefined>(() => "s");
  const route = new PaceRoute({ once() {}, on() {}, off() {} } as never, gate, caller);
  const go = vi.fn();
  const navigate = (path: string, rewrite = false) => {
    const request = {
      url: () => URL + path,
      isNavigationRequest: () => true,
      frame: () => ({ parentFrame: () => null, page: () => ({}) }),
    } as never;
    // As Playwright: the next handler runs only once this one returned.
    const fallback = async () => {
      await Promise.resolve();
      return rewrite ? route.charge(request, URL + "/e", go) : go();
    };
    return (route as unknown as { route(input: object): Promise<void> }).route({
      request: () => request,
      fallback,
      abort: async () => {},
    } as never);
  };
  return { gate, route, go, navigate, caller };
}

it("lets a timer wake two milliseconds past its deadline", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { gate, route, go } = traffic(sb.home);
  gate.release(gate.reserve(URL, false)!);
  const request = { isNavigationRequest: () => false } as never;
  const { charged } = route as unknown as { charged: WeakMap<object, object> };
  charged.set(request, { agent: false, paid: [], maxWaitMs: 3000 });
  const result = route.charge(request, URL, go);
  vi.advanceTimersByTime(3002);
  expect(await result).toBeUndefined();
  expect(go).toHaveBeenCalledOnce();
});

it("uses a new tab's prepaid slot before the tab has an owner", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { route, navigate, go, caller } = traffic(sb.home);
  caller.mockReturnValue(undefined);
  await route.before(URL, "s", true);
  const navigation = navigate("");
  await vi.advanceTimersByTimeAsync(0);
  expect(go).toHaveBeenCalledOnce();
  await navigation;
});

it("leaves another session's prepaid slot for its own request", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { route, navigate, go, caller } = traffic(sb.home);
  await route.before(URL, "t", true);
  const navigation = navigate("");
  await vi.advanceTimersByTimeAsync(2999);
  expect(go).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await navigation;
  caller.mockReturnValue("t");
  await navigate("");
  expect(go).toHaveBeenCalledTimes(2);
});

it("gives a later click its own wait after a step made no request", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { route, navigate, go, gate } = traffic(sb.home);
  await route.before(URL + "#section", "s");
  route.endStep("s");
  await vi.advanceTimersByTimeAsync(MAX_HOLD_MS + 1);
  gate.release(gate.reserve(URL + "/e", false)!);
  await vi.advanceTimersByTimeAsync(5000);
  const click = navigate("", true);
  await vi.advanceTimersByTimeAsync(4999);
  expect(go).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await click;
  expect(go).toHaveBeenCalledOnce();
  expect(route.take("s").some((event) => event.error)).toBe(false);
});

it("keeps the active step's deadline when another session prepays the same URL", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { route, navigate, go } = traffic(sb.home, "62s");
  await navigate("/e");
  const first = route.before(URL, "s");
  await vi.advanceTimersByTimeAsync(3000);
  await first;
  const second = route.before(URL, "other");
  await vi.advanceTimersByTimeAsync(3000);
  await second;
  const navigation = navigate("", true);
  await vi.runAllTimersAsync();
  await navigation;
  expect(go).toHaveBeenCalledOnce();
  expect(route.take("s").some((event) => event.error?.startsWith("PACE_LIMIT"))).toBe(true);
});

it("shares one hold across a navigation and its rewrite", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { navigate, route, go } = traffic(sb.home, "118s", "59s");
  await navigate("/e");
  const charge = vi.spyOn(route, "charge");
  const start = Date.now();
  const navigation = navigate("/c", true);
  await vi.advanceTimersByTimeAsync(59_000);
  expect(charge).toHaveBeenCalledOnce();
  const result = charge.mock.results[0]!.value.then((error: string | undefined) => ({
    error,
    held: Date.now() - start,
  }));
  await vi.runAllTimersAsync();
  await navigation;
  const { error, held } = await result;
  expect(held).toBeLessThanOrEqual(MAX_HOLD_MS);
  expect(error).toMatch(/^PACE_LIMIT/);
  expect(error).toContain("1 s left of 60 s in all. The rest went to the first URL");
  expect(go).toHaveBeenCalledOnce();
});

it("counts the shared budget when the rewrite leaves at ten seconds", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { navigate, go } = traffic(sb.home);
  await navigate("/e");
  const rewritten = navigate("/c", true);
  await vi.advanceTimersByTimeAsync(9999);
  expect(go).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await rewritten;
  vi.advanceTimersByTime(100);
  const last = navigate("/z");
  await vi.advanceTimersByTimeAsync(2899);
  expect(go).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  await last;
  expect(go).toHaveBeenCalledTimes(3);
});

it("counts a prepaid navigation when Chrome requests it", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { navigate, route, gate } = traffic(sb.home);
  await route.before(URL, "s");
  vi.advanceTimersByTime(500);
  await navigate("");
  expect(gate.reserve(URL, false)?.at).toBe(Date.now() + 3000);
});

it("returns the ticket if checking a hold throws", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { navigate, gate } = traffic(sb.home);
  vi.spyOn(gate, "required").mockImplementationOnce(() => {
    throw new Error("clock");
  });
  await navigate("");
  expect(gate.reserve(URL, false)?.at).toBe(Date.now());
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "stops before dispatch when the log's folder is read-only",
  async ({ onTestFinished }) => {
    const sb = sandbox();
    onTestFinished(() => {
      chmodSync(sb.home, 0o700);
      sb.cleanup();
    });
    const { navigate, go, route } = traffic(sb.home);
    writeFileSync(`${sb.home}/pace.json`, "{}");
    chmodSync(sb.home, 0o500);
    await navigate("");
    expect(go).not.toHaveBeenCalled();
    expect(route.take("s")[0]?.error).toMatch(/^PACE_ERROR/);
  },
);

it("reports a late save failure without failing the call", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { navigate, go, gate, route } = traffic(sb.home);
  vi.spyOn(gate as unknown as { save(): void }, "save").mockImplementationOnce(() => {
    throw Object.assign(new Error(), { code: "ENOSPC" });
  });
  await navigate("");
  expect(go).toHaveBeenCalledOnce();
  expect(gate.reserve(URL, false)?.at).toBe(Date.now() + 3000);
  const [event] = route.take("s");
  expect(event?.error).toBeUndefined();
  expect(event?.text).toBe(
    "could not save the pace log (ENOSPC): the next save writes this request, at the latest as the browser closes; a later server misses it only if that fails too",
  );
});

it("folds repeated save failures into one line per code, with the count of requests", () => {
  const unsaved = (code: string, at: number) => ({
    at,
    text: `could not save the pace log (${code}): the next save writes this request, at the latest as the browser closes; a later server misses it only if that fails too`,
  });
  const held = { at: 5, text: "held a request to site.test/x 1.0s: budget site.test/* allows 1 per 3s" };
  const events = [unsaved("ENOSPC", 5), held, unsaved("ENOSPC", 6), unsaved("EACCES", 7), unsaved("ENOSPC", 8), held];
  expect(paceLines(events, 0)).toEqual([
    "could not save the pace log (ENOSPC): the next save writes this request, at the latest as the browser closes; a later server misses it only if that fails too (3 requests)",
    held.text,
    "could not save the pace log (EACCES): the next save writes this request, at the latest as the browser closes; a later server misses it only if that fails too",
    held.text,
  ]);
});

it("retries an unsaved release on close and reports another failure", ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { gate } = traffic(sb.home);
  const once = vi.fn();
  const route = new PaceRoute({ once } as never, gate, () => undefined);
  const save = vi.spyOn(gate as unknown as { save(): void }, "save");
  const blocked = sb.home + "/pace.json." + process.pid + ".tmp";
  mkdirSync(blocked);
  expect(() => gate.release(gate.reserve(URL, false)!)).toThrow();
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  onTestFinished(() => stderr.mockRestore());
  once.mock.calls[0]![1]();
  expect(save).toHaveBeenCalledTimes(2);
  // The last try: the line no longer says it will try again.
  const last =
    /^could not save the pace log \(\w+\) as the browser closed: until this server saves again, a server started now will not count the requests it could not save$/;
  expect(route.take("s")[0]?.text).toMatch(last);
  expect(String(stderr.mock.calls.at(-1)?.[0])).toMatch(
    /^turno-browser-mcp: could not save the pace log \(\w+\) as the browser closed/,
  );
});

it("saves an unsaved release on close once the pace log can be written", ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { gate } = traffic(sb.home);
  const once = vi.fn();
  const route = new PaceRoute({ once } as never, gate, () => undefined);
  const blocked = sb.home + "/pace.json." + process.pid + ".tmp";
  mkdirSync(blocked);
  expect(() => gate.release(gate.reserve(URL, false)!)).toThrow();
  rmdirSync(blocked);
  once.mock.calls[0]![1]();
  const saved = JSON.parse(readFileSync(sb.home + "/pace.json", "utf8")).budgets["site.test/*"];
  expect(saved).toEqual([Date.now()]);
  expect(route.take("s")).toEqual([]);
});

it("queues a later request behind a held rewrite", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { navigate, go } = traffic(sb.home, "7s");
  await navigate("/e");
  const rewrite = navigate("/c", true);
  await vi.advanceTimersByTimeAsync(3200);
  const later = navigate("/z");
  await vi.advanceTimersByTimeAsync(3799);
  expect(go).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await rewrite;
  await vi.advanceTimersByTimeAsync(2999);
  expect(go).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  await later;
  expect(go).toHaveBeenCalledTimes(3);
});

it("saves a held hand-off during another release and restores it once on stop", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { navigate, gate, route } = traffic(sb.home, "7s");
  await navigate("/e");
  const start = Date.now();
  const rewrite = navigate("/c", true);
  await vi.advanceTimersByTimeAsync(3200);
  const file = sb.home + "/pace.json";
  const times = () => JSON.parse(readFileSync(file, "utf8")).budgets["site.test/*"];
  gate.release(gate.reserve("https://other.test", false)!);
  expect(times()).toEqual([start, start + 3000]);
  writeFileSync(file, '{"budgets":{}}');
  gate.probe = () => {
    throw new Error("stop");
  };
  await vi.advanceTimersByTimeAsync(3800);
  await rewrite;
  expect(route.take("s").some((e) => e.error?.includes("stop"))).toBe(true);
  expect(times()).toEqual([start, start + 3000]);
  expect((gate as unknown as { log: Map<string, number[]> }).log.get("site.test/*")).toEqual(times());
});

it("stops a rewrite whose first request was never counted, and leaves no slot behind", async ({ onTestFinished }) => {
  const sb = sandbox();
  onTestFinished(() => sb.cleanup());
  const { gate, route, go } = traffic(sb.home);
  const request = { isNavigationRequest: () => true } as never;
  const { charged } = route as unknown as { charged: WeakMap<object, object> };
  // Taken, never sent: no hand-off time.
  const prior = gate.reserve(URL + "/c", false)!;
  gate.unreserve(URL + "/c", prior);
  charged.set(request, { agent: false, paid: [URL + "/c"], prior });
  expect(await route.charge(request, URL + "/e", go)).toMatch(/PACE_ERROR: a rewritten request reached its new URL/);
  expect(go).not.toHaveBeenCalled();
  expect((gate as unknown as { pending: Set<object> }).pending.size).toBe(0);
});
