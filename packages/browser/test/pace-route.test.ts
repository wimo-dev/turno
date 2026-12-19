import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaceRoute, skewFor, tagSource } from "../src/pace-route.js";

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
