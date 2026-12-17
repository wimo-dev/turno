import type { BrowserContext, Frame, Page } from "patchright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type OpenDialog, dialogRecheck, watchCall } from "../src/call-watchdog.js";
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
    expect(await read).toEqual({ cookies: [], local: [], session: [], complete: false, held: true });
  });

  it("ignores an advisory after its dialog closed", async () => {
    let open: OpenDialog | undefined = { type: "alert", message: "" };
    const recheck = dialogRecheck(() => (open ? [open] : []));
    recheck.notice()();
    open = undefined;
    expect(await Promise.race([recheck.wait(), Promise.resolve("checked")])).toBe("checked");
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

type Listener = (f: unknown) => void;
/** A frame's own origin when blank, its session item, and whether its reads fail or never answer. */
type Own = { origin?: string; session?: string; unreadable?: boolean; slow?: boolean };

const A = "http://127.0.0.1:1";
const B = "http://localhost:1";

/**
 * A fake page whose main frame shows `url`; `frame` adds a frame, `go` and `detach` move one and
 * tell the page's listeners. A frame's own origin is its URL's, or `origin` for a blank one.
 */
function fakePage(url: string, main: Own & { opener?: Page } = {}) {
  const listeners = new Map<string, Listener[]>();
  const frames: Frame[] = [];
  let closed = false;
  const page = {
    isClosed: () => closed,
    opener: async () => main.opener ?? null,
    url: () => frames[0]?.url() ?? "",
    mainFrame: () => frames[0],
    frames: () => [...frames],
    on: (event: string, fn: Listener) => listeners.set(event, [...(listeners.get(event) ?? []), fn]),
    off: () => {},
    localStorage: { items: async () => [] },
    sessionStorage: { items: async () => [] },
  } as unknown as Page;
  const emit = (event: string, frame: unknown) => {
    for (const fn of listeners.get(event) ?? []) fn(frame);
  };
  const urls = new Map<Frame, string>();
  const frame = (at: string, parent?: Frame, own: Own = {}): Frame => {
    const origin = () =>
      (urls.get(f) ?? "").startsWith("http") ? new URL(urls.get(f) ?? "").origin : (own.origin ?? A);
    const f = {
      url: () => urls.get(f) ?? "",
      parentFrame: () => parent ?? null,
      page: () => page,
      // The read of the storage, or of the origin alone (`self.origin`).
      evaluate: async (fn: () => unknown) => {
        if (own.unreadable) throw new Error("Execution context was destroyed");
        if (own.slow) return new Promise(() => {});
        if (!String(fn).includes("Storage")) return origin();
        return { origin: origin(), local: [], session: own.session ? [{ name: "k", value: own.session }] : [] };
      },
    } as unknown as Frame;
    urls.set(f, at);
    frames.push(f);
    emit("frameattached", f);
    return f;
  };
  frame(url, undefined, main);
  return {
    page,
    main: frames[0] as Frame,
    emit,
    frame,
    go: (f: Frame, to: string) => {
      urls.set(f, to);
      emit("framenavigated", f);
    },
    detach: (f: Frame) => {
      frames.splice(frames.indexOf(f), 1);
      emit("framedetached", f);
    },
    close: () => {
      closed = true;
    },
  };
}

/**
 * The read after a script on a page of A: `before` opens pages before the script starts, `during`
 * while it runs; `related` and `dialog` stand for the host's opener links and dialogs.
 */
function readAfter(opts: {
  before?: (open: (p: Page) => void) => void;
  during?: (open: (p: Page) => void, own: Page) => void;
  related?: (p: Page) => boolean;
  dialog?: (p: Page) => boolean;
  blankOrigin?: (f: Frame) => string | undefined;
  own?: ReturnType<typeof fakePage>;
  known?: (pages: readonly Page[], open: (page: Page) => void) => Promise<void>;
  cutoff?: () => Promise<void>;
  whileReading?: (open: (p: Page) => void) => Promise<void>;
}) {
  const pages: Page[] = [];
  let onPage: ((p: Page) => void) | undefined;
  const ctx = {
    cookies: async () => [],
    pages: () => pages,
    on: (_: string, fn: (p: Page) => void) => {
      onPage = fn;
    },
    off: () => {},
  } as unknown as BrowserContext;
  const own = (opts.own ?? fakePage(`${A}/`)).page;
  pages.push(own);
  opts.before?.((p) => pages.push(p));
  const open = (p: Page) => {
    pages.push(p);
    onPage?.(p);
  };
  const scope = new ScriptStart(ctx, own, {
    known: async (pages) => opts.known?.(pages, open),
    recheckCutoff: opts.cutoff,
    related: async (_, near) => new Set(near.filter((p) => opts.related?.(p) ?? true)),
    dialog: (p) => opts.dialog?.(p) ?? false,
    blankOrigin: (f) => opts.blankOrigin?.(f),
  });
  opts.during?.(open, own);
  return new StorageGuard(new Redactor()).refresh(ctx, own, opts.whileReading?.(open), scope);
}

describe("the read after a page script, in the pages of its group", () => {
  let loading: (() => void) | undefined;
  it.each(["during", "after", "indirect", "stable"])(
    "classifies the opener dialog with a %s popup event",
    async (when) => {
      vi.useFakeTimers();
      const own = fakePage(`${A}/`);
      const popup = fakePage(`${A}/popup`, { opener: own.page });
      const never = () => new Promise<never>(() => {});
      own.page.localStorage.items = own.page.sessionStorage.items = never;
      const evaluate = popup.main.evaluate.bind(popup.main);
      vi.spyOn(popup.main, "evaluate").mockImplementation(async (...args) => {
        if (when === "during") popup.go(popup.main, `${B}/next`);
        return evaluate(...args);
      });
      const seen = await readAfter({
        own,
        before: (open) => open(popup.page),
        whileReading: async (open) => {
          await vi.advanceTimersByTimeAsync(0);
          if (when === "after") popup.go(popup.main, `${B}/next`);
          if (when === "indirect") open(fakePage(`${A}/new`, { opener: popup.page }).page);
        },
      });
      expect(seen).toMatchObject({ complete: false, held: when === "stable" });
    },
  );

  it.each([
    { earlierDialog: false, closeAt: 950, delay: 150, expected: "normal" },
    { earlierDialog: true, closeAt: 950, delay: 150, expected: "normal" },
    { earlierDialog: true, closeAt: undefined, delay: 0, expected: "normal" },
    { earlierDialog: true, closeAt: undefined, delay: 750, expected: "normal" },
    { earlierDialog: true, closeAt: undefined, delay: 1_200, expected: "withheld" },
  ])("rechecks late pages with dialog=$earlierDialog, close=$closeAt and delay=$delay", async (scenario) => {
    vi.useFakeTimers();
    const { earlierDialog, closeAt, delay, expected } = scenario;
    let dialog: OpenDialog | undefined = earlierDialog ? { type: "alert", message: "" } : undefined;
    const recheck = dialogRecheck(() => (dialog ? [dialog] : []));
    const own = fakePage(`${A}/`);
    own.page.localStorage.items = async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return [];
    };
    let start!: () => void;
    const read = new Promise<void>((resolve) => (start = resolve));
    const work = read.then(async () => {
      const seen = await readAfter({
        own,
        cutoff: recheck.wait,
        known: async (pages, open) => {
          if (pages.includes(own.page)) setTimeout(() => open(fakePage(`${B}/`).page), 25);
          else await new Promise((resolve) => setTimeout(resolve, delay));
        },
        related: () => false,
      });
      return seen.complete ? "normal" : "withheld";
    });
    const result = watchCall<string>(
      work,
      5_000,
      () => false,
      (reason) => reason,
      {
        open: () => !!dialog,
        on: () => () => {},
        recheckNotice: recheck.notice,
      },
    );
    if (closeAt !== undefined) {
      await vi.advanceTimersByTimeAsync(closeAt);
      dialog = undefined;
    }
    start();
    const arrived = vi.fn();
    void result.then(arrived);
    if (closeAt === undefined && delay === 1_200) {
      await vi.advanceTimersByTimeAsync(899);
      expect(arrived).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } else {
      await vi.advanceTimersByTimeAsync(closeAt === undefined ? 850 : 250);
    }
    expect(arrived).toHaveBeenCalledExactlyOnceWith(expected);
    expect(await result).toBe(expected);
    await vi.runAllTimersAsync();
  });

  it("gives a second dialog its own advisory and cleans up the watchdog", async () => {
    vi.useFakeTimers();
    let dialog = { type: "alert", message: "" } as const;
    const recheck = dialogRecheck(() => [dialog]);
    let finish!: (value: string) => void;
    const work = new Promise<string>((resolve) => (finish = resolve));
    const closeListener = vi.fn();
    let wake = () => {};
    const result = watchCall(
      work,
      5_000,
      () => false,
      (reason) => reason,
      {
        open: () => true,
        on: (listener) => {
          wake = listener;
          return closeListener;
        },
        recheckNotice: recheck.notice,
      },
    );
    const first = vi.fn();
    void recheck.wait().then(first);
    await vi.advanceTimersByTimeAsync(950);
    expect(first).toHaveBeenCalledTimes(1);
    dialog = { type: "alert", message: "" };
    wake();
    const second = vi.fn();
    void recheck.wait().then(second);
    await vi.advanceTimersByTimeAsync(899);
    expect(second).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(second).toHaveBeenCalledTimes(1);
    finish("normal");
    expect(await result).toBe("normal");
    expect(closeListener).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("rechecks overlapping dialogs after the opener closes (popup open: %s)", async (popupOpen) => {
    vi.useFakeTimers();
    const opener: OpenDialog = { type: "alert", message: "" };
    const popup: OpenDialog = { type: "alert", message: "" };
    let dialogs = [opener];
    const recheck = dialogRecheck(() => dialogs);
    let finish!: (value: string) => void;
    const work = new Promise<string>((resolve) => (finish = resolve));
    let wake = () => {};
    const answer = watchCall(
      work,
      5_000,
      () => false,
      (reason) => reason,
      {
        open: () => dialogs.length > 0,
        on: (listener) => {
          wake = listener;
          return () => {};
        },
        recheckNotice: recheck.notice,
      },
    );
    const notice = vi.fn();
    void recheck.wait().then(notice);
    await vi.advanceTimersByTimeAsync(100);
    dialogs = [opener, popup];
    wake();
    await vi.advanceTimersByTimeAsync(400);
    dialogs = popupOpen ? [popup] : [];
    await vi.advanceTimersByTimeAsync(499);
    expect(notice).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(notice).toHaveBeenCalledTimes(popupOpen ? 1 : 0);
    finish("normal");
    expect(await answer).toBe("normal");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets a late page's recheck finish while the person has the browser", async () => {
    vi.useFakeTimers();
    const own = fakePage(`${A}/`);
    const late = fakePage(`${B}/`);
    let addPage!: (page: Page) => void;
    const ctx = {
      cookies: async () => [],
      pages: () => [own.page],
      on: (_: string, fn: (page: Page) => void) => {
        addPage = fn;
      },
      off: () => {},
    } as unknown as BrowserContext;
    let showDialog!: () => void;
    const shows = new Promise<void>((resolve) => (showDialog = resolve));
    own.page.localStorage.items = own.page.sessionStorage.items = heldPage().localStorage.items;
    let dialog: OpenDialog | undefined;
    const recheck = dialogRecheck(() => (dialog ? [dialog] : []));
    const scope = new ScriptStart(ctx, own.page, {
      recheckCutoff: recheck.wait,
      known: async (pages) => {
        if (pages.includes(late.page)) await new Promise((resolve) => setTimeout(resolve, 1_200));
      },
      related: async () => new Set<Page>(),
      dialog: () => false,
    });
    const work = new StorageGuard(new Redactor())
      .refresh(ctx, own.page, shows, scope)
      .then((seen) => (seen.held ? "empty" : "withheld"));
    let wake = () => {};
    // The person has the browser for the whole call: the dialog grace never answers.
    const answer = watchCall<string>(
      work,
      5_000,
      () => true,
      (reason) => reason,
      {
        open: () => !!dialog,
        on: (listener) => {
          wake = listener;
          return () => {};
        },
        recheckNotice: recheck.notice,
      },
    );
    const arrived = vi.fn();
    void answer.then(arrived);
    await vi.advanceTimersByTimeAsync(0);
    addPage(late.page);
    dialog = { type: "alert", message: "" };
    wake();
    showDialog();
    await vi.advanceTimersByTimeAsync(1_199);
    expect(arrived).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(arrived).toHaveBeenCalledExactlyOnceWith("empty");
  });

  it.each(["unrelated", "group"])("classifies an opener dialog after resolving a late %s page", async (kind) => {
    vi.useFakeTimers();
    const own = fakePage(`${A}/`);
    own.page.localStorage.items = own.page.sessionStorage.items = heldPage().localStorage.items;
    const seen = await readAfter({
      own,
      whileReading: async (open) => {
        await vi.advanceTimersByTimeAsync(0);
        open(fakePage(`${B}/`, kind === "group" ? { opener: own.page } : {}).page);
      },
      related: () => kind === "group",
    });
    expect(seen).toMatchObject({ complete: false, held: kind === "unrelated" });
  });

  it("reads a popup of the script's origin that stays, with its own items", async () => {
    const seen = await readAfter({
      during: (open, opener) => {
        const popup = fakePage("about:blank", { session: "kept", opener });
        open(popup.page);
        popup.go(popup.main, `${A}/`);
      },
    });
    expect(seen.complete).toBe(true);
    expect(seen.session).toEqual([{ name: "k", value: "kept" }]);
  });

  it("does not hold a slow page of the group while the script's own page loads its next document", async () => {
    vi.useFakeTimers();
    const own = fakePage(`${A}/`);
    let settled = false;
    const read = readAfter({ own, before: (open) => open(fakePage(`${A}/`, { slow: true }).page) }).then((seen) => {
      settled = true;
      return seen;
    });
    own.emit("request", { isNavigationRequest: () => true, frame: () => own.main });
    await vi.advanceTimersByTimeAsync(751);
    expect(settled, "the slow page waited for the script's page to load").toBe(true);
    expect((await read).complete).toBe(false);
  });

  it("counts a popup that closed before the read as not read", async () => {
    const seen = await readAfter({
      during: (open, opener) => {
        const popup = fakePage(`${A}/`, { opener });
        open(popup.page);
        popup.close();
      },
    });
    expect(seen.complete).toBe(false);
  });

  it("counts a blank popup sent to another site as not read", async () => {
    const seen = await readAfter({
      during: (open, opener) => {
        const popup = fakePage("about:blank", { opener });
        open(popup.page);
        popup.go(popup.main, `${B}/`);
      },
    });
    expect(seen.complete).toBe(false);
  });

  it("counts a popup first seen on another site as not read: it started as a blank page", async () => {
    const seen = await readAfter({ during: (open, opener) => open(fakePage(`${B}/`, { opener }).page) });
    expect(seen.complete).toBe(false);
  });

  it("reads a frame of the script's origin in a page of another site, with its own items", async () => {
    const seen = await readAfter({
      before: (open) => {
        const host = fakePage(`${B}/host`);
        host.frame(`${A}/inner`, host.main, { session: "inner" });
        open(host.page);
      },
    });
    expect(seen.complete).toBe(true);
    expect(seen.session).toEqual([{ name: "k", value: "inner" }]);
  });

  it("reads a blank window of the script's origin by the origin it reports", async () => {
    const seen = await readAfter({ before: (open) => open(fakePage("about:blank", { session: "blank" }).page) });
    expect(seen.complete).toBe(true);
    expect(seen.session).toEqual([{ name: "k", value: "blank" }]);
  });

  it("skips a frame of another site", async () => {
    const seen = await readAfter({
      before: (open) => {
        const host = fakePage(`${B}/host`);
        host.frame(`${B}/inner`, host.main, { session: "other" });
        open(host.page);
      },
    });
    expect(seen).toMatchObject({ complete: true, session: [] });
  });

  it("counts a frame of the script's origin that moves to another site, or detaches, as not read", async () => {
    for (const end of ["go", "detach"] as const) {
      let host: ReturnType<typeof fakePage> | undefined;
      let inner: Frame | undefined;
      const seen = await readAfter({
        before: (open) => {
          host = fakePage(`${B}/host`);
          inner = host.frame(`${A}/inner`, host.main);
          open(host.page);
        },
        during: () => {
          if (!host || !inner) return;
          if (end === "go") host.go(inner, `${B}/next`);
          else host.detach(inner);
        },
      });
      expect(seen.complete, end).toBe(false);
    }
  });

  it("counts a dialog in a page of the group as not read, and says which page", async () => {
    let other: Page | undefined;
    const seen = await readAfter({
      before: (open) => {
        other = fakePage(`${A}/other`).page;
        open(other);
      },
      dialog: (p) => p === other,
    });
    expect(seen.complete).toBe(false);
    expect(seen.stalled).toEqual({ page: other, dialog: true });
  });

  it("reads a page of the group whose blank frame, of its origin, loads another site", async () => {
    const seen = await readAfter({
      before: (open) => {
        const other = fakePage(`${A}/other`);
        open(other.page);
        loading = () => other.go(other.frame("about:blank", other.main), `${B}/ad`);
      },
      during: () => loading?.(),
    });
    expect(seen.complete).toBe(true);
  });

  it("reads the frames of a page of the group whose frame of another site shows a dialog", async () => {
    let other: Page | undefined;
    const seen = await readAfter({
      before: (open) => {
        const host = fakePage(`${A}/other`, { session: "kept" });
        host.frame(`${B}/ad`, host.main);
        other = host.page;
        open(other);
      },
      dialog: (p) => p === other,
    });
    expect(seen).toMatchObject({ complete: true, session: [{ name: "k", value: "kept" }] });
  });

  it("reads a page of the group whose blank URL has a fragment, by the origin it reports", async () => {
    const seen = await readAfter({ before: (open) => open(fakePage("about:blank#k", { session: "kept" }).page) });
    expect(seen).toMatchObject({ complete: true, session: [{ name: "k", value: "kept" }] });
  });

  it("reads the group of a script on a blank page by the origin its document reports", async () => {
    const seen = await readAfter({
      own: fakePage("about:blank"),
      before: (open) => open(fakePage(`${A}/opener`, { session: "kept" }).page),
    });
    expect(seen).toMatchObject({ complete: true, session: [{ name: "k", value: "kept" }] });
  });

  it("counts the read as not finished when the origin of the script's blank page cannot be read", async () => {
    const seen = await readAfter({ own: fakePage("about:blank", { unreadable: true }) });
    expect(seen.complete).toBe(false);
  });

  it("skips a blank frame known to be of another origin until it moves", async () => {
    for (const moves of [false, true]) {
      let host: ReturnType<typeof fakePage> | undefined;
      let blank: Frame | undefined;
      const seen = await readAfter({
        before: (open) => {
          host = fakePage(`${B}/host`);
          blank = host.frame("about:blank", host.main, { session: "blank" });
          open(host.page);
        },
        during: () => {
          if (moves && host && blank) host.go(blank, "about:blank");
        },
        blankOrigin: (f) => (f === blank ? B : undefined),
      });
      expect(seen.session, `moves: ${moves}`).toEqual(moves ? [{ name: "k", value: "blank" }] : []);
    }
  });

  it("leaves out a page outside the group, a dialog in it included", async () => {
    let other: Page | undefined;
    const seen = await readAfter({
      before: (open) => {
        other = fakePage(`${A}/other`, { session: "unrelated" }).page;
        open(other);
      },
      related: (p) => p !== other,
      dialog: (p) => p === other,
    });
    expect(seen).toMatchObject({ complete: true, session: [] });
  });
});
