import type { Page } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answers, boundSnapshots, snapshotCheck } from "../src/frame-answer.js";

/**
 * How `boundSnapshots` takes the snapshot of a page, on a stand-in page and a fake clock: what
 * each snapshot call is asked for, when it starts, and which frames `onSilent` hears.
 */

type Options = Record<string, unknown> | undefined;

/** A child frame that answers the frame check at once until `quiet`, and never after. */
interface Child {
  quiet: boolean;
  detached: boolean;
  asked: number;
  url(): string;
  isDetached(): boolean;
  evaluate(): Promise<unknown>;
}

/** A frame of another site than the page (`http://127.0.0.1/`) unless `url` says otherwise. */
function child(quiet = false, { detached = false, url = "http://localhost/ad" } = {}): Child {
  const c: Child = {
    quiet,
    detached,
    asked: 0,
    url: () => url,
    isDetached: () => c.detached,
    evaluate: () => {
      c.asked++;
      return c.quiet ? new Promise(() => {}) : Promise.resolve(1);
    },
  };
  return c;
}

/** Each snapshot call: what it was asked for, and when it started on the fake clock. */
interface Call {
  options: Options;
  at: number;
}

/**
 * A page with `children`, whose n-th snapshot call (from 1) is `take(options, n)`, and whose main
 * frame answers a trivial script after `busy()` ms (`Infinity`: never; an error: fails with it at
 * once); `asked` counts those.
 */
function stand(
  children: Child[],
  take: (options: Options, n: number) => Promise<unknown>,
  busy: () => number | Error = () => 0,
) {
  const main = {
    asked: 0,
    options: undefined as unknown,
    url: () => "http://127.0.0.1/",
    isDetached: () => false,
    evaluate: (_fn: unknown, _arg: unknown, options: unknown) => {
      main.asked++;
      main.options = options;
      const ms = busy();
      if (ms instanceof Error) return Promise.reject(ms);
      return Number.isFinite(ms) ? new Promise((resolve) => setTimeout(() => resolve(1), ms)) : new Promise(() => {});
    },
  };
  const calls: Call[] = [];
  const heard: Child[][] = [];
  const page = {
    mainFrame: () => main,
    frames: () => [main, ...children],
    ariaSnapshot(options?: Options) {
      calls.push({ options, at: performance.now() });
      return take(options, calls.length);
    },
  } as unknown as Page & { ariaSnapshot: (options?: Options) => Promise<unknown> };
  boundSnapshots(page, (frames) => heard.push(frames as unknown as Child[]));
  /** Starts a snapshot; `settled` is its value, or the error it threw. */
  const snap = (options?: Options) => {
    const settled = page.ariaSnapshot(options).then(
      (value) => value,
      (error: unknown) => error,
    );
    return { settled };
  };
  return { calls, heard, snap, main };
}

const SNAPSHOT = '- button "Quote"';
const SHORT = '- button "Quote" (short)';
const atOnce = () => Promise.resolve(SNAPSHOT);
/** A snapshot that a silent frame holds: it never comes back within the test. */
const held = () => new Promise(() => {});
const later = (ms: number, value: unknown = SNAPSHOT) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
const timeoutError = (ms: unknown) =>
  Object.assign(new Error(`page.ariaSnapshot: Timeout ${ms}ms exceeded.`), { name: "TimeoutError" });
const timedOut = (options: Options) => Promise.reject(timeoutError(options?.timeout));
/** A snapshot that runs out of the time it was asked for, at that time. */
const runsOut = (options: Options) => later(Number(options?.timeout)).then(() => timedOut(options));

describe("a snapshot of a page, on a fake clock", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    snapshotCheck.after = undefined;
  });

  it("is taken as asked, with no frame check, on a page with no child frames", async () => {
    const checked = vi.fn(async () => {});
    snapshotCheck.after = checked;
    const { calls, heard, snap } = stand([], atOnce);
    const options = { mode: "ai" };
    expect(await snap(options).settled).toBe(SNAPSHOT);
    expect(checked).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toBe(options);
    expect(heard).toEqual([]);
  });

  it("is taken as asked, with no frame check, when the only child frame is detached", async () => {
    const gone = child(true, { detached: true });
    const checked = vi.fn(async () => {});
    snapshotCheck.after = checked;
    const { calls, snap } = stand([gone], () => later(5_000));
    const options = { mode: "ai" };
    const { settled } = snap(options);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await settled).toBe(SNAPSHOT);
    expect(calls[0]?.options).toBe(options);
    expect(gone.asked).toBe(0);
    expect(checked).not.toHaveBeenCalled();
  });

  it("is taken once, as asked, on a page whose frames answer, however long the page takes", async () => {
    const ad = child();
    const { calls, heard, snap } = stand([ad], () => later(5_000));
    const options = { mode: "ai" };
    const { settled } = snap(options);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await settled).toBe(SNAPSHOT);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toBe(options);
    // The frames were asked again while it was out.
    expect(ad.asked).toBeGreaterThan(1);
    expect(heard).toEqual([]);
  });

  it("starts beside the frame check, not after it", async () => {
    const ad = child(true);
    const { calls, snap } = stand([ad], (_, n) => (n === 1 ? held() : atOnce()));
    void snap({ mode: "ai" });
    await vi.advanceTimersByTimeAsync(0);
    expect(ad.asked).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("adds a short snapshot once a frame of another site is found silent, and answers with it", async () => {
    const ad = child(true);
    const { calls, heard, snap } = stand([ad], (_, n) => (n === 1 ? held() : Promise.resolve(SHORT)));
    const { settled } = snap({ mode: "ai", timeout: 30_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await settled).toBe(SHORT);
    expect(calls.map((c) => c.options)).toEqual([
      { mode: "ai", timeout: 30_000 },
      { mode: "ai", timeout: 2_000 },
    ]);
    expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBe(1_000);
    expect(heard).toEqual([[ad]]);
  });

  it("finds a frame that goes silent right after it answered the check, within a watch and a second", async () => {
    const ad = child();
    const { calls, heard, snap } = stand([ad], (_, n) => {
      if (n > 1) return Promise.resolve(SHORT);
      ad.quiet = true;
      return held();
    });
    const { settled } = snap({ mode: "ai" });
    await vi.advanceTimersByTimeAsync(1_250);
    expect(await settled).toBe(SHORT);
    expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBe(1_250);
    expect(heard).toEqual([[ad]]);
  });

  it("checks less often the longer the snapshot is out, up to every 2 s", async () => {
    const ad = child();
    const { calls, heard, snap } = stand([ad], (_, n) => (n === 1 ? held() : Promise.resolve(SHORT)));
    const { settled } = snap({ mode: "ai" });
    // Checks at 0, 250, 750, 1750, 3750, 5750: the frame goes silent at 5000, is asked at 5750,
    // and counts as silent a second later.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ad.asked).toBe(5);
    ad.quiet = true;
    await vi.advanceTimersByTimeAsync(1_750);
    expect(await settled).toBe(SHORT);
    expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBe(6_750);
    expect(heard).toEqual([[ad]]);
  });

  it("names a silent frame of the page's own site, but waits for the snapshot as asked", async () => {
    const own = child(true, { url: "http://127.0.0.1/ad" });
    const { calls, heard, snap } = stand([own], () => later(5_000));
    const { settled } = snap({ mode: "ai" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await settled).toBe(SNAPSHOT);
    expect(calls).toHaveLength(1);
    expect(heard).toEqual([[own]]);
  });

  it("names a blank silent frame, but waits for the snapshot as asked", async () => {
    const blank = child(true, { url: "about:blank" });
    const { calls, snap } = stand([blank], () => later(5_000));
    const { settled } = snap({ mode: "ai" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await settled).toBe(SNAPSHOT);
    expect(calls).toHaveLength(1);
  });

  it("keeps waiting for the snapshot as asked when the short one times out", async () => {
    const ad = child(true);
    const { calls, snap } = stand([ad], (options, n) => (n === 1 ? later(5_000) : timedOut(options)));
    const { settled } = snap({ mode: "ai" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await settled).toBe(SNAPSHOT);
    expect(calls).toHaveLength(2);
  });

  it("answers with the short snapshot when the one as asked fails while it is out", async () => {
    const ad = child(true);
    const { snap } = stand([ad], (_, n) =>
      n === 1 ? later(1_500).then(() => timedOut({ timeout: 1_500 })) : later(1_000, SHORT),
    );
    const { settled } = snap({ mode: "ai" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await settled).toBe(SHORT);
  });

  it("throws the first snapshot's error when both fail", async () => {
    const ad = child(true);
    const first = timeoutError(30_000);
    const { snap } = stand([ad], (options, n) =>
      n === 1 ? later(3_000).then(() => Promise.reject(first)) : timedOut(options),
    );
    const { settled } = snap({ mode: "ai" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await settled).toBe(first);
  });

  it("adds no short snapshot when the caller asked for 2 s or less, and still names the frame", async () => {
    const ad = child(true);
    const { calls, heard, snap } = stand([ad], () => later(1_500));
    const { settled } = snap({ mode: "ai", timeout: 1_500 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await settled).toBe(SNAPSHOT);
    expect(calls.map((c) => c.options)).toEqual([{ mode: "ai", timeout: 1_500 }]);
    expect(heard).toEqual([[ad]]);
  });

  it("names a frame the check found silent, also when the snapshot came back in time", async () => {
    const ad = child(true);
    const { calls, heard, snap } = stand([ad], atOnce);
    const { settled } = snap({ mode: "ai" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await settled).toBe(SNAPSHOT);
    expect(calls).toHaveLength(1);
    expect(heard).toEqual([[ad]]);
  });

  it("takes a short snapshot first when a frame is already known silent, then the one as asked", async () => {
    const ad = child(true);
    void answers(ad as never);
    await vi.advanceTimersByTimeAsync(1_000);
    const { calls, heard, snap } = stand([ad], (options, n) => (n === 1 ? timedOut(options) : atOnce()));
    expect(await snap({ mode: "ai" }).settled).toBe(SNAPSHOT);
    expect(calls.map((c) => c.options)).toEqual([{ mode: "ai", timeout: 2_000 }, { mode: "ai" }]);
    expect(heard).toEqual([[ad]]);
  });

  it("lets another error of the short snapshot through when a frame is already known silent", async () => {
    const ad = child(true);
    void answers(ad as never);
    await vi.advanceTimersByTimeAsync(1_000);
    const closed = new Error("Target page, context or browser has been closed");
    const { calls, snap } = stand([ad], (_, n) => (n === 1 ? Promise.reject(closed) : atOnce()));
    expect(await snap({ mode: "ai" }).settled).toBe(closed);
    expect(calls).toHaveLength(1);
  });

  it("takes a frame already known silent as asked when the caller asked for 2 s or less", async () => {
    const ad = child(true);
    void answers(ad as never);
    await vi.advanceTimersByTimeAsync(1_000);
    const { calls, heard, snap } = stand([ad], atOnce);
    expect(await snap({ mode: "ai", timeout: 1_500 }).settled).toBe(SNAPSHOT);
    expect(calls.map((c) => c.options)).toEqual([{ mode: "ai", timeout: 1_500 }]);
    expect(heard).toEqual([[ad]]);
  });

  it("after a snapshot that ran out of time with a frame of another site silent, waits for the page before the next one", async () => {
    let wait: number | Error = 0;
    const ad = child(true);
    // The snapshot as asked and the short one both run out of time; later ones answer.
    const { calls, main, snap } = stand(
      [ad],
      (options, n) => (n <= 2 ? runsOut(options) : atOnce()),
      () => wait,
    );
    const first = snap({ mode: "ai", timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first.settled).toMatchObject({ name: "TimeoutError" });
    expect(main.asked).toBe(0);
    wait = 2_000;
    const { settled } = snap({ mode: "ai", timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await settled).toBe(SNAPSHOT);
    expect(main.asked).toBe(1);
    // In the isolated world, so the page sees nothing.
    expect(main.options).toEqual({ isolatedContext: true });
    expect((calls[2]?.at ?? 0) - 5_000).toBe(2_000);
    // Answered: the snapshot after it does not wait.
    expect(await snap({ mode: "ai" }).settled).toBe(SNAPSHOT);
    expect(main.asked).toBe(1);
  });

  it("waits for a busy page at most 3 s, then takes the snapshot", async () => {
    const ad = child(true);
    const { calls, snap } = stand(
      [ad],
      (options, n) => (n <= 2 ? runsOut(options) : atOnce()),
      () => Number.POSITIVE_INFINITY,
    );
    const first = snap({ mode: "ai", timeout: 10_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    await first.settled;
    const { settled } = snap({ mode: "ai", timeout: 10_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await settled).toBe(SNAPSHOT);
    expect((calls[2]?.at ?? 0) - 10_000).toBe(3_000);
  });

  it("takes the snapshot at once when the wait's own check fails", async () => {
    const ad = child(true);
    const { calls, main, snap } = stand(
      [ad],
      (options, n) => (n <= 2 ? runsOut(options) : atOnce()),
      () => new Error("Execution context was destroyed"),
    );
    const first = snap({ mode: "ai", timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await first.settled;
    expect(await snap({ mode: "ai", timeout: 5_000 }).settled).toBe(SNAPSHOT);
    expect(main.asked).toBe(1);
    expect((calls[2]?.at ?? 0) - 5_000).toBe(0);
  });

  it("keeps every attempt of one call within the caller's time and the 3 s wait, when each runs out", async () => {
    const ad = child(true);
    // Every snapshot runs out of its time, and the main frame never answers.
    const { calls, main, snap } = stand([ad], runsOut, () => Number.POSITIVE_INFINITY);
    const took: number[] = [];
    for (const _ of [1, 2]) {
      const started = performance.now();
      const { settled } = snap({ mode: "ai", timeout: 10_000 });
      void settled.then(() => took.push(performance.now() - started));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await settled).toMatchObject({ name: "TimeoutError" });
    }
    // The first call: the snapshot as asked, with the short one beside it. The second: the 3 s
    // wait, the short one, then what is left of the caller's 10 s, not the whole 10 s again.
    expect(took).toEqual([10_000, 13_000]);
    expect(calls.map((c) => c.options?.timeout)).toEqual([10_000, 2_000, 2_000, 8_000]);
    expect(main.asked).toBe(1);
  });

  it("names a frame of the page's own site already known silent, and takes the snapshot once, as asked", async () => {
    const own = child(true, { url: "http://127.0.0.1/ad" });
    void answers(own as never);
    await vi.advanceTimersByTimeAsync(1_000);
    const { calls, heard, snap } = stand([own], atOnce);
    const options = { mode: "ai", timeout: 30_000 };
    const { settled } = snap(options);
    await vi.advanceTimersByTimeAsync(0);
    expect(await settled).toBe(SNAPSHOT);
    expect(calls.map((c) => c.options)).toEqual([options]);
    expect(heard).toEqual([[own]]);
  });

  it("fails at the caller's time on every call when the page stays busy and its frames answer", async () => {
    const { calls, main, snap } = stand([child()], runsOut, () => Number.POSITIVE_INFINITY);
    for (const n of [1, 2]) {
      const started = performance.now();
      let done = false;
      const { settled } = snap({ mode: "ai", timeout: 30_000 });
      void settled.then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      expect(await settled).toMatchObject({ name: "TimeoutError" });
      expect(performance.now() - started).toBe(30_000);
      expect(calls).toHaveLength(n);
    }
    expect(main.asked).toBe(0);
  });

  it("does not wait after a snapshot that failed for another reason", async () => {
    const { main, snap } = stand(
      [child()],
      (_, n) => (n === 1 ? Promise.reject(new Error("Target page, context or browser has been closed")) : atOnce()),
      () => Number.POSITIVE_INFINITY,
    );
    await snap({ mode: "ai" }).settled;
    expect(await snap({ mode: "ai" }).settled).toBe(SNAPSHOT);
    expect(main.asked).toBe(0);
  });

  it("lets any other error through without a short snapshot", async () => {
    const closed = new Error("Target page, context or browser has been closed");
    const { calls, snap } = stand([child()], () => Promise.reject(closed));
    expect(await snap({ mode: "ai" }).settled).toBe(closed);
    expect(calls).toHaveLength(1);
  });
});
