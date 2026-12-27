import type { Frame, Page } from "patchright-core";
import { sameSiteFrame } from "./health.js";

/** What a probe needs of a frame: patchright's `evaluate`, whose isolatedContext option picks the isolated world. */
export interface ProbeFrame {
  evaluate(fn: () => number, arg: undefined, options: { isolatedContext: boolean }): Promise<unknown>;
}

/**
 * Frames that do not answer. A child frame whose renderer is busy for good (a cross-site iframe
 * whose script loops forever runs in its own process, so the page around it keeps working) never
 * answers a script, and everything that reads every frame then waits with it: Playwright's page
 * snapshot retries the frame until its own 30-second timeout, once per snapshot, and a read of
 * the page's fields waits forever. Beside such a read, each child frame is asked for a trivial
 * script, in patchright's isolated world so the page sees nothing; one that has not answered
 * within `FRAME_ANSWER_MS` counts as silent. A frame that answers with an error (it is navigating,
 * or it is gone) did answer.
 */

/** How long a child frame has to answer a trivial script. */
export const FRAME_ANSWER_MS = 1_000;

/**
 * The probe still waiting for each frame, and when it was sent: a silent frame is asked once, not
 * once per read, and one already found silent is not waited for again until it answers.
 */
const pending = new WeakMap<object, { asked: Promise<void>; since: number }>();

function probe(frame: ProbeFrame): { asked: Promise<void>; since: number } {
  let entry = pending.get(frame);
  if (!entry) {
    const asked = frame
      .evaluate(() => 1, undefined, { isolatedContext: true })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => pending.delete(frame));
    entry = { asked, since: performance.now() };
    pending.set(frame, entry);
  }
  return entry;
}

/** True when `frame` was asked over `ms` ago and has not answered yet: no need to wait on it again. */
export function knownSilent(frame: ProbeFrame, ms = FRAME_ANSWER_MS): boolean {
  const entry = pending.get(frame);
  return entry !== undefined && performance.now() - entry.since >= ms;
}

/** Whether `frame` answers within `ms` of being asked. */
export async function answers(frame: ProbeFrame, ms = FRAME_ANSWER_MS): Promise<boolean> {
  const { asked, since } = probe(frame);
  const left = since + ms - performance.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, left));
  });
  try {
    return await Promise.race([asked.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `read()` of a child frame, or `silent` when the frame does not answer a trivial script within
 * `FRAME_ANSWER_MS`: a frame already found silent is not read at all, since the read would wait
 * with it for good.
 */
export async function unlessSilent<T>(frame: ProbeFrame, read: () => Promise<T>, silent: T): Promise<T> {
  if (knownSilent(frame)) return silent;
  const reading = read();
  const quiet = answers(frame).then((ok) => (ok ? new Promise<never>(() => {}) : silent));
  return await Promise.race([reading, quiet]);
}

/** The child frames of `page` that do not answer within `ms`, in page order. */
export async function silentFrames(page: Page, ms = FRAME_ANSWER_MS): Promise<Frame[]> {
  const main = page.mainFrame();
  const children = page.frames().filter((f) => f !== main && !f.isDetached());
  if (!children.length) return [];
  const answered = await Promise.all(children.map((f) => answers(f as unknown as ProbeFrame, ms)));
  return children.filter((_, i) => !answered[i]);
}

/** `frame`'s URL, and its parent's when that is not the page itself: how a note names it. */
export function frameName(frame: Frame): string {
  const url = frame.url() || "about:blank";
  const parent = frame.parentFrame();
  return parent?.parentFrame() ? `${url} (inside ${parent.url() || "about:blank"})` : url;
}

/**
 * How long a snapshot may take while a child frame of another site is silent. Playwright retries
 * the silent frame until the snapshot's timeout and then leaves it empty; the page's own frames
 * answer well within this.
 */
const SNAPSHOT_WITH_SILENT_FRAME_MS = 2_000;

/**
 * How long the frames are left alone between two checks while a snapshot is out: `WATCH_MS` after
 * the first, twice as long after each further one, up to `WATCH_MAX_MS`. A frame most often goes
 * silent right after the page loads; each check costs the page a little work, which adds up over
 * a long snapshot.
 */
const WATCH_MS = 250;
const WATCH_MAX_MS = 2_000;

/**
 * Whether `frame` runs in a process of its own: Chrome puts a frame of another site in its own
 * process, so only such a frame can stop answering while the page around it keeps working. A
 * silent frame of the page's own site, or a blank one, shares the page's process: a second
 * snapshot would wait behind whatever holds it.
 */
function ownProcess(frame: Frame, page: Page): boolean {
  let host = "";
  try {
    host = new URL(frame.url()).hostname;
  } catch {
    return false;
  }
  return host !== "" && !sameSiteFrame(frame.url(), page.mainFrame().url());
}

/** The frames among `frames` that do not answer within `FRAME_ANSWER_MS`, in their order. */
async function silentAmong(frames: Frame[]): Promise<Frame[]> {
  const answered = await Promise.all(frames.map((f) => answers(f as unknown as ProbeFrame)));
  return frames.filter((_, i) => !answered[i]);
}

/**
 * For tests: runs after the frame check that starts beside a snapshot, with the frames it found
 * silent, before its result counts. A test makes a frame go silent here, right after it answered.
 */
export const snapshotCheck: { after?: (page: Page, silent: Frame[]) => Promise<void> } = {};

/**
 * Pages whose last snapshot ran out of time while a frame of another site was silent. That
 * snapshot gives up on the frame sooner than the old code did, but Playwright does not stop its
 * script at the deadline, so the page's main thread can still be busy with it when the next
 * snapshot starts, and that one's time would run while it waits.
 */
const overran = new WeakSet<Page>();

/** The longest wait for such a page before the next snapshot: about what the old code spent before its snapshot. */
const SETTLE_MAX_MS = 3_000;

/** Waits until the main frame of `page` answers a trivial script, or `ms` passed. */
async function settled(page: Page, ms: number): Promise<void> {
  const main = page.mainFrame() as unknown as ProbeFrame;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([main.evaluate(() => 1, undefined, { isolatedContext: true }).catch(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };
const outcome = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );

/**
 * Makes every aria snapshot of `page` (Playwright MCP's `page.ariaSnapshot` and
 * `ariaSnapshotJSON`) stop waiting for a child frame that does not answer, so a silent frame comes
 * out empty instead of holding the result for Playwright's 30 seconds. `onSilent` hears the silent
 * frames of each snapshot that had any. Undone with the returned function.
 *
 * A page without child frames gets the snapshot as asked. On any other page, the frames are
 * checked beside the snapshot, and again with a growing pause up to `WATCH_MAX_MS` while it is
 * out; once a frame of another site is found silent, a short snapshot runs beside it, and the
 * first of the two to come back is the answer. After a snapshot that ran out of time with such a
 * frame silent, the next one first waits up to `SETTLE_MAX_MS` for the page to answer.
 */
export function boundSnapshots(page: Page, onSilent: (frames: Frame[]) => void): () => void {
  type Options = Record<string, unknown> | undefined;
  type Snap = (options?: Options) => Promise<unknown>;
  const target = page as unknown as { ariaSnapshot: Snap; ariaSnapshotJSON?: Snap };
  const text = target.ariaSnapshot;
  const json = target.ariaSnapshotJSON;
  const isTimeout = (error: unknown) => (error as Error)?.name === "TimeoutError";
  const children = () => {
    const main = page.mainFrame();
    return page.frames().filter((f) => f !== main && !f.isDetached());
  };

  /**
   * The time left of the caller's, for one more attempt of the same call: the attempts of one
   * call share it, so together they never take longer than the caller asked. `Infinity` when the
   * caller asked for no time.
   */
  type Left = () => number;
  const shortTime = (left: Left) => Math.min(SNAPSHOT_WITH_SILENT_FRAME_MS, left());
  const within = (options: Options, left: Left): Options =>
    Number.isFinite(left()) ? { ...options, timeout: left() } : options;

  /** A frame of another site already silent holds any snapshot that reads it: a short one first, then the rest of the time. */
  const short = async (snap: Snap, options: Options, asked: number, left: Left) => {
    if (asked <= SNAPSHOT_WITH_SILENT_FRAME_MS) return await snap.call(page, options);
    try {
      return await snap.call(page, { ...options, timeout: shortTime(left) });
    } catch (error) {
      if (!isTimeout(error)) throw error;
      return await snap.call(page, within(options, left));
    }
  };

  const watched = async (snap: Snap, options: Options, asked: number, left: Left) => {
    const named = new Set<Frame>();
    const name = (frames: Frame[]) => {
      const fresh = frames.filter((f) => !named.has(f));
      for (const f of fresh) named.add(f);
      if (fresh.length) onSilent(fresh);
    };
    // The check goes out before the snapshot, so a frame of the page's own process answers it
    // before the snapshot's script holds that process.
    const first = silentFrames(page).then(async (silent) => {
      await snapshotCheck.after?.(page, silent);
      return silent;
    });
    const full = outcome(snap.call(page, options));
    let ending = false;
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    let second: Promise<Outcome> | undefined;
    // Settles with the short snapshot's outcome, once there is one.
    let started = (_: Promise<Outcome>) => {};
    const launched = new Promise<Outcome>((resolve) => {
      started = (p) => void p.then(resolve);
    });
    const watch = async () => {
      let round = first;
      let pause = WATCH_MS;
      for (;;) {
        const silent = await round;
        if (ending) return;
        name(silent);
        if (asked > SNAPSHOT_WITH_SILENT_FRAME_MS && silent.some((f) => ownProcess(f, page))) {
          second = outcome(snap.call(page, { ...options, timeout: shortTime(left) }));
          started(second);
          return;
        }
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([ended, new Promise((resolve) => (timer = setTimeout(resolve, pause)))]);
        clearTimeout(timer);
        pause = Math.min(pause * 2, WATCH_MAX_MS);
        if (ending) return;
        round = silentAmong(children().filter((f) => ownProcess(f, page)));
      }
    };
    void watch();
    try {
      const got = await Promise.race([
        full.then((o) => ({ o, isSecond: false })),
        launched.then((o) => ({ o, isSecond: true })),
      ]);
      ending = true;
      end();
      if (got.o.ok) {
        if (!got.isSecond) name(await first);
        return got.o.value;
      }
      // One of the two failed: the other one is the answer, or the first one's error.
      const other = got.isSecond ? await full : second ? await second : undefined;
      if (other?.ok) return other.value;
      const error = got.isSecond ? (other as { error: unknown }).error : got.o.error;
      throw error;
    } finally {
      ending = true;
      end();
    }
  };

  const bounded =
    (snap: Snap): Snap =>
    async (options) => {
      const live = children();
      if (!live.length) return await snap.call(page, options);
      const asked =
        typeof options?.timeout === "number" && options.timeout > 0 ? options.timeout : Number.POSITIVE_INFINITY;
      if (overran.has(page)) await settled(page, Math.min(asked, SETTLE_MAX_MS));
      // Each attempt from here on gets what is left of the caller's time; at least 1 ms, since 0
      // means no limit to Playwright.
      const deadline = performance.now() + asked;
      const left: Left = () => (Number.isFinite(asked) ? Math.max(1, Math.round(deadline - performance.now())) : asked);
      try {
        const known = live.filter((f) => knownSilent(f as unknown as ProbeFrame));
        let value: unknown;
        // A known silent frame of the page's own site, or a blank one, is named by the watch.
        if (known.some((f) => ownProcess(f, page))) {
          onSilent(known);
          value = await short(snap, options, asked, left);
        } else value = await watched(snap, options, asked, left);
        overran.delete(page);
        return value;
      } catch (error) {
        // A page that is only busy takes the next snapshot as asked, with no wait.
        const silentAway = children().some((f) => ownProcess(f, page) && knownSilent(f as unknown as ProbeFrame));
        if (isTimeout(error) && silentAway) overran.add(page);
        else overran.delete(page);
        throw error;
      }
    };
  target.ariaSnapshot = bounded(text);
  if (json) target.ariaSnapshotJSON = bounded(json);
  return () => {
    target.ariaSnapshot = text;
    if (json) target.ariaSnapshotJSON = json;
  };
}
