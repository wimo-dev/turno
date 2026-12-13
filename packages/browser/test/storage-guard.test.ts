import type { BrowserContext, Page } from "patchright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Redactor } from "../src/redact.js";
import { StorageGuard } from "../src/storage-guard.js";

afterEach(() => {
  vi.useRealTimers();
});

/** A page whose scripts a dialog holds: its web storage reads never answer. */
function heldPage(): Page {
  const never = () => new Promise<never>(() => {});
  return {
    isClosed: () => false,
    url: () => "http://127.0.0.1/",
    localStorage: { items: never },
    sessionStorage: { items: never },
  } as unknown as Page;
}

const context = { cookies: async () => [] } as unknown as BrowserContext;

describe("the storage guard's read after a call", () => {
  it("ends at once when a dialog in the page's tab family holds the page", async () => {
    vi.useFakeTimers();
    let settled = false;
    const read = new StorageGuard(new Redactor()).refresh(context, heldPage(), Promise.resolve()).then((seen) => {
      settled = true;
      return seen;
    });
    // No timer runs: only the dialog can end the read.
    await vi.advanceTimersByTimeAsync(0);
    expect(settled, "the read waited for its 750 ms limit").toBe(true);
    expect(await read).toEqual({ cookies: [], local: [], session: [], complete: false });
  });

  it("still waits up to its limit when no dialog shows", async () => {
    vi.useFakeTimers();
    let settled = false;
    const read = new StorageGuard(new Redactor()).refresh(context, heldPage()).then((seen) => {
      settled = true;
      return seen;
    });
    await vi.advanceTimersByTimeAsync(749);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await read).complete).toBe(false);
    expect(settled).toBe(true);
  });
});
