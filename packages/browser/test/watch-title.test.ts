import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { titleOf } from "../src/watch.js";

/**
 * A tab loading a new document. One that loads has an empty title until its document is parsed;
 * one that does not load in time already shows the title of its head, and its load wait runs out
 * at the timeout it is given, as Playwright's does.
 */
function loadingPage(loads: boolean) {
  let title = loads ? "" : "A slow page";
  const page = {
    waitForLoadState: async (_state: string, options: { timeout: number }) => {
      if (!loads) {
        await new Promise((r) => setTimeout(r, options.timeout));
        throw new Error(`Timeout ${options.timeout}ms exceeded.`);
      }
      title = "B";
    },
    title: async () => title,
  };
  return page as unknown as Page;
}

describe("a tab's title for the pause note", () => {
  it("is read once the tab's new document is parsed, not while it loads", async () => {
    expect(await titleOf(loadingPage(true))).toBe("B");
  });

  it("is still read within the second when the tab's document does not load in time", async () => {
    expect(await titleOf(loadingPage(false))).toBe("A slow page");
  });
});
