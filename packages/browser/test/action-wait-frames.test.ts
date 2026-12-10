import { describe, expect, it } from "vitest";
import { type SettleFrame, type SettlePage, domQuiet } from "../src/action-wait.js";

/**
 * The DOM check of the wait after an action asks every frame whether it is still. A frame that
 * never answers (an iframe whose navigation never commits, seen live at about:blank; a frame of
 * another site whose script never yields) must not hold the action: a child that answers late
 * counts as still and is not asked again in that action; a main frame that answers late is busy.
 */

type Answer = "still" | "moving" | "never";

function fakePage(answers: Answer[]): { page: SettlePage; asked: number[] } {
  const asked = answers.map(() => 0);
  const frames = answers.map(
    (answer, i) =>
      ({
        url: () => (i ? "about:blank" : "https://example.test/"),
        evaluate: () => {
          asked[i]!++;
          if (answer === "never") return new Promise(() => {});
          return Promise.resolve(answer === "still");
        },
      }) as unknown as SettleFrame,
  );
  const page = { isClosed: () => false, frames: () => frames, mainFrame: () => frames[0] } as unknown as SettlePage;
  return { page, asked };
}

describe("domQuiet", () => {
  it("treats a child frame that never answers as still, and stops asking it", async () => {
    const { page, asked } = fakePage(["still", "never", "still"]);
    const silent = new WeakSet<SettleFrame>();
    const t0 = performance.now();
    expect(await domQuiet(page, 200, silent)).toBe("quiet");
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(await domQuiet(page, 200, silent)).toBe("quiet");
    expect(asked).toEqual([2, 1, 2]);
  });

  it("is busy when the main frame never answers, and still sees a busy child", async () => {
    expect(await domQuiet(fakePage(["never", "still"]).page, 100, new WeakSet())).toBe("busy");
    expect(await domQuiet(fakePage(["still", "moving"]).page, 100, new WeakSet())).toBe("busy");
  });
});
