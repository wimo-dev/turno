import type { BrowserContext, Page } from "patchright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Redactor } from "../src/redact.js";
import { ScriptStart, StorageGuard } from "../src/storage-guard.js";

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

/** A page at `url` whose session holds `session`, opened by `opener`; `go` moves its main frame. */
function fakePage(url: string, opts: { opener?: Page; closed?: boolean; session?: string } = {}) {
  const frame = { url: () => url };
  const listeners: [string, (f: unknown) => void][] = [];
  const page = {
    isClosed: () => !!opts.closed,
    url: () => url,
    opener: async () => opts.opener ?? null,
    mainFrame: () => frame,
    on: (event: string, fn: (f: unknown) => void) => listeners.push([event, fn]),
    off: () => {},
    localStorage: { items: async () => [] },
    sessionStorage: { items: async () => (opts.session ? [{ name: "k", value: opts.session }] : []) },
  } as unknown as Page;
  const emit = (event: string, arg: unknown) => {
    for (const [e, fn] of listeners) if (e === event) fn(arg);
  };
  const go = (to: string) => {
    url = to;
    emit("framenavigated", frame);
  };
  return { page, go, emit, frame };
}

describe("the read after a page script, of the pages it opened", () => {
  const A = "http://127.0.0.1:1/";
  const B = "http://localhost:1/";
  /** The read after a script whose popup opens at `url`, then shows each of `moves`. */
  const read = (url: string, opts: { closed?: boolean; session?: string } = {}, moves: string[] = []) => {
    let onPage: ((p: Page) => void) | undefined;
    const ctx = {
      cookies: async () => [],
      on: (_: string, fn: (p: Page) => void) => {
        onPage = fn;
      },
      off: () => {},
    } as unknown as BrowserContext;
    const { page: opener } = fakePage(A);
    const scope = new ScriptStart(ctx, opener);
    const popup = fakePage(url, { ...opts, opener });
    onPage?.(popup.page);
    for (const to of moves) popup.go(to);
    return new StorageGuard(new Redactor()).refresh(ctx, opener, undefined, scope);
  };

  it("reads a popup of the opener's origin that stays, with its own items", async () => {
    const seen = await read("about:blank", { session: "kept" }, [A]);
    expect(seen.complete).toBe(true);
    expect(seen.session).toEqual([{ name: "k", value: "kept" }]);
  });

  it("counts a popup that closed before the read as not read", async () => {
    expect((await read(A, { closed: true })).complete).toBe(false);
  });

  it("counts a blank popup sent to another site as not read", async () => {
    expect((await read("about:blank", {}, [B])).complete).toBe(false);
  });

  it("counts a popup first seen on another site as not read: it started as its opener's blank page", async () => {
    expect((await read(B)).complete).toBe(false);
  });

  it("counts a popup of another site sent to a blank page as not read", async () => {
    expect((await read(B, {}, ["about:blank"])).complete).toBe(false);
  });
});

describe("the read after a page script that navigates its page", () => {
  const ctx = { cookies: async () => [], on: () => {}, off: () => {} } as unknown as BrowserContext;
  /** The read after a script whose page starts a main-frame navigation to each of `to`, none committed. */
  const read = (to: string[]) => {
    const { page, emit, frame } = fakePage("http://127.0.0.1:1/");
    const scope = new ScriptStart(ctx, page);
    for (const url of to)
      emit("request", {
        isNavigationRequest: () => true,
        frame: () => frame,
        url: () => url,
        redirectedFrom: () => null,
      });
    return new StorageGuard(new Redactor()).refresh(ctx, page, undefined, scope);
  };

  it("counts a navigation to another origin as leaving the page as soon as it starts, even one that comes back", async () => {
    expect((await read(["http://127.0.0.1:1/next"])).complete).toBe(true);
    expect((await read(["http://localhost:1/"])).complete).toBe(false);
    expect((await read(["http://localhost:1/", "http://127.0.0.1:1/back"])).complete).toBe(false);
  });
});
