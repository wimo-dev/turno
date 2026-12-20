import type { Page } from "patchright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Deadline, SHOW_MS, TargetReads, deadlineIn } from "../src/target-read.js";

/**
 * When the check before an action looks for a target that is not on the page, on a fake clock: the
 * looks it sends, against the call's time to show (`showBy`).
 */

/** A page with no element: the first look times out, every look after it finds nothing. */
function emptyPage(looks: number[]): Page {
  const timedOut = () =>
    Promise.reject(Object.assign(new Error("locator.evaluate: Timeout exceeded"), { name: "TimeoutError" }));
  const locator = { evaluate: timedOut, first: () => locator };
  return {
    locator: () => locator,
    $$eval: async () => {
      looks.push(Date.now());
      return { count: 0 };
    },
    isClosed: () => false,
  } as unknown as Page;
}

/** The looks the check sends for `#go` within `by`, as offsets from `from`, and what it gives. */
async function looksFor(from: number, by: Deadline): Promise<{ looks: number[]; judged: unknown }> {
  const looks: number[] = [];
  const judging = new TargetReads().judge(emptyPage(looks), "#go", true, by);
  await vi.advanceTimersByTimeAsync(by.ms);
  return { looks: looks.map((at) => at - from), judged: await judging };
}

describe("the check's looks for a target not on the page", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends its last look before showBy, and none at showBy", async () => {
    const from = 1_000_000;
    vi.useFakeTimers({ now: from, toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { looks, judged } = await looksFor(from, deadlineIn(5_000, from));
    expect(judged).toEqual({ error: '"#go" does not match any elements.' });
    // Its last wait ends at showBy exactly, and no look goes out then.
    expect(looks.at(-1)).toBeLessThan(SHOW_MS);
    expect(looks.filter((at) => at >= SHOW_MS)).toEqual([]);
  });

  // The looks are due at 0, 20, 70, 170, 270, 520 ms from the start: a showBy at 521 ms makes the
  // one at 520 ms the last 1 ms before it, and a showBy at 520 ms leaves it out.
  it.each([
    ["sends a look due 1 ms before showBy", 521, [0, 20, 70, 170, 270, 520]],
    ["sends no look due at showBy", 520, [0, 20, 70, 170, 270]],
  ])("%s", async (_, showMs, want) => {
    const from = 1_000_000;
    vi.useFakeTimers({ now: from, toFake: ["setTimeout", "clearTimeout", "Date"] });
    const by: Deadline = { showBy: from + showMs, until: from + 5_000, ms: 5_000 };
    expect((await looksFor(from, by)).looks).toEqual(want);
  });
});
