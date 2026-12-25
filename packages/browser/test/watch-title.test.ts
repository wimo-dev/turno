import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { titleOf } from "../src/watch.js";

/** A tab loading a new document: its title is empty until the document is parsed. */
function loadingPage(loads: boolean) {
  let title = "";
  const page = {
    waitForLoadState: async () => {
      if (!loads) throw new Error("Timeout 1000ms exceeded.");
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

  it("is what the tab has when its document does not load in time", async () => {
    expect(await titleOf(loadingPage(false))).toBe("");
  });
});
