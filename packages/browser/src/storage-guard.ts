import { readFile } from "node:fs/promises";
import type { BrowserContext, Frame, Page, Request, Response } from "patchright-core";
import { NAVIGATION_CAP_MS, type SettlePage, windowOpens } from "./action-wait.js";
import { originOf } from "./page-origin.js";
import { StorageWrites } from "./storage-writes.js";
import type { Redactor } from "./redact.js";
import {
  MASK,
  STORAGE_READ_TOOLS,
  type StateCookie,
  type StorageState,
  cookieMaskReason,
  listCookieLifetimes,
  maskCookieText,
  maskWebStorageText,
  secretStrings,
  stateHoldsMask,
  unmaskStorageState,
  unmaskStorageValue,
} from "./storage-mask.js";
import type { ToolResult } from "./upstream.js";

/**
 * Keeps session cookie and token values away from the model, whichever tool would show them
 * (`storage-mask.ts` says which values). After every stock call the browser's cookies and the
 * current page's localStorage and sessionStorage are read, and each masked value joins the
 * host's redactor, so the value reads `[masked]` in any result: a cookie tool, `document.cookie`
 * through browser_evaluate, a response body, a console message, a snapshot, a file a tool wrote,
 * the act model's prompt. The storage tools' own lines are masked by the rule too, short values
 * included, and a mask the model writes back stands for the value it hides.
 *
 * What a script can still do: browser_evaluate and browser_run_code_unsafe can transform a value
 * (base64, reversed, split) before returning it, which no redaction of the result catches. The
 * docs' security page lists that and the other limits.
 */

/** Longest a read of the page's web storage may take: a page that is navigating can stall it. */
const STORAGE_READ_MS = 750;

/**
 * The page's localStorage and sessionStorage items, or none when they cannot be read in time or
 * `held` resolves first: a dialog that holds the page's scripts holds the read with them, so the
 * read would only run out its time. `complete` says whether both were read; the next call reads
 * them again. After a page script (`scope`), the frames of the script's origin in the other pages
 * of its group are read too (`ScriptStart`), all at once.
 */
async function webStorage(
  page: Page | undefined,
  held?: Promise<void>,
  scope?: ScriptStart,
): Promise<GroupRead & { held: boolean; read: Item[] }> {
  if (!page || page.isClosed()) return { local: [], session: [], complete: !scope?.left(page), held: false, read: [] };
  let cut = false;
  let missed = false;
  // A read of a page that is navigating waits for its next document: when the script's page
  // started a navigation, a read of that page (`own`) that runs out its time waits for that
  // navigation to load (`ScriptStart.loaded`), once, and then reads the next document anew, with
  // its time again, so the limit holds for the read alone. The read it sent before stays with the
  // document it left, which a loaded machine fails late, after the next one loaded. A read of
  // another page of the group does not wait.
  const timed = async <T>(
    work: (over: () => boolean) => Promise<T | undefined>,
    own = false,
  ): Promise<T | undefined> => {
    let timer: NodeJS.Timeout | undefined;
    let over = false;
    // Each read stops once a later one starts.
    let reads = 0;
    const start = () => {
      const mine = ++reads;
      return work(() => over || reads !== mine);
    };
    let result = start();
    const late = Symbol("late");
    const byDialog = Symbol("byDialog");
    // The wait for a navigation also ends when the read itself answers.
    let pending = true;
    const done = () => {
      pending = false;
      return true;
    };
    const answered = result.then(done, done);
    try {
      for (let waited = false; ; waited = true) {
        const found = await Promise.race([
          result,
          new Promise<typeof late>((resolve) => {
            timer = setTimeout(() => resolve(late), STORAGE_READ_MS);
          }),
          ...(held ? [held.then((): typeof byDialog => byDialog)] : []),
        ]);
        clearTimeout(timer);
        if (found === byDialog) cut = true;
        else if (found === undefined) missed = true;
        if (found !== late) return found === byDialog ? undefined : found;
        if (waited || !own || !scope || !(await Promise.race([scope.loaded(held), answered]))) {
          missed = true;
          return undefined;
        }
        if (pending) result = start();
      }
    } finally {
      over = true;
      clearTimeout(timer);
    }
  };
  const origin = scope ? await scope.ready : originOf(page.url());
  // A script page whose URL gives no origin (a blank page of its opener's) is read by the origin its
  // document reports; one whose origin could not be read is not finished.
  const byDocument = !!scope && originOf(page.url()) === undefined && origin !== OPAQUE;
  const own = page === scope?.page;
  const ownRead = byDocument
    ? timed(() => frameItems(page.mainFrame()), own).then((got) =>
        origin !== undefined && got?.origin === origin ? [got.local, got.session] : [undefined, undefined],
      )
    : Promise.all(
        (["localStorage", "sessionStorage"] as const).map((kind) =>
          timed((over) => itemsOf(page, kind, origin === OPAQUE ? undefined : origin, over), own),
        ),
      );
  const [[local, session], group] = await Promise.all([
    ownRead,
    scope?.readGroup(page, ownRead, (frame) => timed(() => frameItems(frame))),
  ]);
  const left = scope?.left(page) ?? false;
  const complete = !left && local !== undefined && session !== undefined && (group?.complete ?? true);
  // What the pages wrote during the script counts too, a value removed or replaced since included.
  const wrote = scope?.writes?.written ?? [];
  const kept = (inLocal: boolean) =>
    wrote.filter((w) => w.local === inLocal).map(({ name, value }) => ({ name, value }));
  const read = {
    local: [...(local ?? []), ...(group?.local ?? [])],
    session: [...(session ?? []), ...(group?.session ?? [])],
  };
  const written = { local: kept(true), session: kept(false) };
  return {
    local: [...read.local, ...written.local],
    session: [...read.session, ...written.session],
    // Apart, for the redactor: what the read found, without what the script wrote.
    read: [...read.local, ...read.session],
    complete,
    ...(group?.stalled ? { stalled: group.stalled } : {}),
    held: !complete && cut && !missed && !left && (group?.complete ?? true) && !group?.stalled && !scope?.started(),
    ...(group?.opened ? { opened: group.opened } : {}),
  };
}

/** A page of the script's group whose read did not finish: it shows a dialog, or did not answer. */
interface Stalled {
  page: Page;
  dialog: boolean;
}

type GroupRead = Pick<StorageSeen, "local" | "session" | "complete" | "stalled" | "opened">;

/** A frame's origin and web storage, read in an isolated world: its own origin, whatever its URL says. */
async function frameItems(frame: Frame): Promise<{ origin: string; local?: Item[]; session?: Item[] } | undefined> {
  return await frame
    .evaluate(
      () => {
        const all = (s: Storage) =>
          Array.from({ length: s.length }, (_, i) => {
            const name = s.key(i) ?? "";
            return { name, value: s.getItem(name) ?? "" };
          });
        try {
          return { origin: self.origin, local: all(localStorage), session: all(sessionStorage) };
        } catch {
          return { origin: self.origin };
        }
      },
      undefined,
      { isolatedContext: true },
    )
    .catch(() => undefined);
}

/** Whether `frame` is `target` or a frame under it. */
function within(frame: Frame, target: Frame): boolean {
  for (let at: Frame | null = frame; at; at = at.parentFrame()) if (at === target) return true;
  return false;
}

/** Whether `url` is a blank or srcdoc document's, whose origin is its creator's. */
function isBlank(url: string): boolean {
  return url === "" || /^about:(blank|srcdoc)([?#]|$)/.test(url);
}

/** The origin a document reports when it has none of its own (`data:`, a sandboxed frame). */
const OPAQUE = "null";

/** A document a watched frame showed during the script, as it was recorded: see `ScriptStart`. */
interface Shown {
  frame: Frame;
  /** The URLs of the frame and its ancestors, the top last, when it showed the document. */
  chain: string[];
  /** The origin of the page that opened the frame's page: its first, blank document's. */
  seed?: string | typeof SCRIPT;
  /** Whether it is the first document of a page that opened, before any other it showed. */
  first?: boolean;
  /** Whether the frame moved during the script (not a document seen as the script started). */
  moved: boolean;
}

/** The seed of a page the script's own page opened: of the script's origin, however it is read. */
const SCRIPT = Symbol("script");

/** How a page script's read meets the script page's group (`host.ts` keeps the opener links). */
export interface ScriptGroup {
  /** Resolves shortly before the dialog watchdog answers, if it is armed. */
  recheckCutoff?(): Promise<void> | undefined;
  /** Resolves once the opener of each of `pages` is known. */
  known(pages: readonly Page[]): Promise<void>;
  /**
   * Those of `pages` linked to `page` by opener as Chrome reported it, either way and at any
   * depth, also once the opener closed or the page no longer reaches it.
   */
  related(page: Page, pages: readonly Page[]): Promise<Set<Page>>;
  /** Whether `page` shows a dialog now. */
  dialog(page: Page): boolean;
  /** The origin a blank or srcdoc frame reported last, when known. */
  blankOrigin?(frame: Frame): string | undefined;
  /** Whether the writes of `page`'s browser can be watched (`StorageWrites`: Chrome only). */
  writable?(page: Page): boolean;
  /**
   * The windows Chrome reported created since `started` with an opener in `page`'s group, with
   * or without a page yet: for each, whether it closed since.
   */
  openedIn?(page: Page, started: number): boolean[];
}

/**
 * Where a page script started, for the read after it: that read is complete only on the same page,
 * still open and of the origin the script started on, and on the script page's group: the pages
 * linked to it by opener, either way and at any depth, the only windows its scripts can reach
 * (`window.open("", name)` looks in the group only). `host.ts` records the opener Chrome reports
 * for each page as the page is created, so a link stays once the opener closes or the page no
 * longer reaches it (`noopener`, COOP, `opener = null`). The script's origin is its page's, read
 * from the document when the URL does not say (a blank page): a read that cannot tell it is not
 * finished. In the group, the top document of each other page is read unless its URL gives another
 * origin or none (`data:`), and each frame whose storage is apart from its page's top document
 * (under a document of another origin, or under a blank top document), in the isolated world,
 * which reports the frame's own origin; its items are kept when that is the script's. The read counts as not finished when a
 * frame to read does not answer in time (a dialog that holds it), when a page of the group whose
 * frames are all of the script's origin shows a dialog (it holds them all), or when a frame that
 * showed a document of the script's origin with storage of its own then showed another origin,
 * detached, or closed with its page. A popup starts with a blank document of its opener's origin,
 * so one that shows another site counts as that. A navigation of the script's page's main frame (a
 * form the script submits) is watched as well, for the read to wait for its document (`loaded`).
 */
export class ScriptStart {
  /** The script's origin; undefined when it could not be read, `OPAQUE` when it has none. */
  readonly ready: Promise<string | undefined>;
  /** What the pages wrote during the script, in Chrome; the script runs once they are watched. */
  readonly writes?: StorageWrites;
  private readonly watched = new Set<Page>();
  private readonly shown: Shown[] = [];
  private readonly detached = new Set<Frame>();
  private readonly unwatch: (() => void)[] = [];
  private readonly seeds: Promise<void>[] = [];
  private readonly onPage = (page: Page) => {
    this.watch(page);
    const main = page.mainFrame();
    // A page that opens starts with a blank document of its opener's origin (a tab nobody opened
    // has none to keep), which the event may already have left behind.
    this.seeds.push(
      page
        .opener()
        .then((opener) => {
          if (opener)
            this.shown.push({
              frame: main,
              chain: [],
              seed: opener === this.page ? SCRIPT : originOf(opener.url()),
              first: true,
              moved: true,
            });
        })
        .catch(() => {}),
    );
    if (!isBlank(page.url())) this.note(main, true);
  };
  /** The request of a navigation of the page's main frame that has no document yet. */
  private navigating: Request | undefined;
  /** Whether such a navigation committed its document, which may still be loading. */
  private committed = false;
  private asked = false;
  private settled: (() => void) | undefined;
  private waited: Promise<boolean> | undefined;
  private readonly onRequest = (request: Request) => {
    if (request.isNavigationRequest() && request.frame() === this.page?.mainFrame()) this.navigating = request;
  };
  private readonly onCommit = (frame: Frame) => {
    if (frame !== this.page?.mainFrame() || !this.navigating) return;
    this.committed = true;
    this.end();
  };
  // A navigation that brings no document: a download or an error fails its request, a 204 or 205 answers it.
  private readonly onFailed = (request: Request) => request === this.navigating && this.end();
  private readonly onResponse = (response: Response) =>
    response.request() === this.navigating && [204, 205].includes(response.status()) && this.end();
  private readonly end = () => {
    this.navigating = undefined;
    this.settled?.();
  };

  /** Whether the script's page started a navigation or asked for a new page. */
  started(): boolean {
    return this.navigating !== undefined || this.committed || this.asked;
  }

  /**
   * Waits until a navigation of the page's main frame since the script started has brought its
   * document to `domcontentloaded`, and turno's world on it answers, or ended without one, for up
   * to `NAVIGATION_CAP_MS` or until `held` resolves. The load of a document of another origin is
   * not waited for, only its commit: the read refuses it. True when there was such a navigation,
   * for the read to have its time again. The reads share one wait.
   */
  loaded(held?: Promise<void>): Promise<boolean> {
    this.waited ??= (async () => {
      const page = this.page;
      if (!page || (!this.navigating && !this.committed)) return false;
      let timer: NodeJS.Timeout | undefined;
      const deadline = performance.now() + NAVIGATION_CAP_MS;
      const cut = Promise.race([
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, NAVIGATION_CAP_MS);
        }),
        ...(held ? [held] : []),
      ]);
      try {
        if (this.navigating) await Promise.race([new Promise<void>((resolve) => (this.settled = resolve)), cut]);
        if (this.committed && !this.navigating && originOf(page.url()) === (await this.ready)) {
          const timeout = Math.max(1, deadline - performance.now());
          await Promise.race([page.waitForLoadState("domcontentloaded", { timeout }).catch(() => {}), cut]);
          // The first call in turno's world on a new document sets that world up, which takes most
          // of a read's time on a loaded machine: made here, under this wait's limit, so the read
          // after it has its time for itself.
          await Promise.race([
            page
              .mainFrame()
              .evaluate(() => 0, undefined, { isolatedContext: true })
              .catch(() => {}),
            cut,
          ]);
        }
        return true;
      } finally {
        clearTimeout(timer);
      }
    })();
    return this.waited;
  }

  constructor(
    private readonly context: BrowserContext,
    readonly page: Page | undefined,
    private readonly group?: ScriptGroup,
    private readonly startedAt = performance.now(),
  ) {
    if (page && group?.writable?.(page)) this.writes = new StorageWrites((p) => group.dialog(p));
    const byUrl = page ? originOf(page.url()) : undefined;
    this.ready =
      !page || byUrl !== undefined
        ? Promise.resolve(byUrl)
        : bounded(
            page
              .mainFrame()
              .evaluate(() => self.origin, undefined, { isolatedContext: true })
              .catch(() => undefined),
          );
    for (const p of context.pages()) {
      if (p === page) continue;
      this.watch(p);
      for (const frame of p.frames()) this.note(frame, false);
    }
    for (const frame of page?.frames() ?? []) if (frame !== page?.mainFrame()) this.note(frame, false);
    if (page) this.watch(page);
    context.on("page", this.onPage);
    if (!page) return;
    page.on("request", this.onRequest);
    page.on("framenavigated", this.onCommit);
    page.on("requestfailed", this.onFailed);
    page.on("response", this.onResponse);
    page.on("close", this.end);
    // A page the script asks for, heard before the page itself is (`Page.windowOpen`).
    const opens = windowOpens(page as unknown as SettlePage);
    if (!opens) return;
    const heard = () => {
      this.asked = true;
    };
    opens.listeners.add(heard);
    this.unwatch.push(() => opens.listeners.delete(heard));
  }

  private watch(page: Page): void {
    this.watched.add(page);
    for (const target of [page, ...page.frames().filter((f) => f.parentFrame())]) this.writes?.watch(target);
    const navigated = (frame: Frame) => {
      if (frame.parentFrame()) this.writes?.watch(frame);
      if (frame !== this.page?.mainFrame()) this.note(frame, true);
    };
    const detached = (frame: Frame) => {
      this.detached.add(frame);
    };
    page.on("frameattached", navigated);
    page.on("framenavigated", navigated);
    page.on("framedetached", detached);
    this.unwatch.push(() => {
      page.off("frameattached", navigated);
      page.off("framenavigated", navigated);
      page.off("framedetached", detached);
    });
  }

  /** Records the document `frame` shows now; its origin is told once the script's is known. */
  private note(frame: Frame, moved: boolean): void {
    const chain: string[] = [];
    for (let at: Frame | null = frame; at; at = at.parentFrame()) chain.push(at.url());
    this.shown.push({ frame, chain, moved });
  }

  /**
   * The origin of a document `frame` showed, by its URLs: a blank or srcdoc frame's is its
   * nearest ancestor's that has one; a blank top document of a page that was open already counts
   * as the script's.
   */
  private from(shown: Shown, origin: string): string | undefined {
    if (shown.seed !== undefined) return shown.seed === SCRIPT ? origin : shown.seed;
    for (const url of shown.chain) if (!isBlank(url)) return originOf(url) ?? `opaque ${url}`;
    return origin;
  }

  /**
   * Whether a document of the script's origin, in a frame whose chain of URLs is `chain` (the frame
   * first, the top last), keeps storage apart from its page's top document: it is the top
   * document, or a frame up its chain is of another origin, or the top one is blank.
   */
  private own(chain: readonly string[], origin: string): boolean {
    return (
      chain.length < 2 || chain.some((url, i) => (isBlank(url) ? i === chain.length - 1 : originOf(url) !== origin))
    );
  }

  /**
   * The frames that showed a document of the script's origin with storage of its own (`ours`),
   * and those of them that then showed another, detached, or closed with their page (`left`).
   */
  private history(origin: string): { ours: Set<Frame>; left: Set<Frame> } {
    const state = new Map<Frame, { ours: boolean; foreign: boolean; left: boolean }>();
    const ordered = [...this.shown.filter((s) => s.first), ...this.shown.filter((s) => !s.first)];
    for (const shown of ordered) {
      const seen = state.get(shown.frame) ?? { ours: false, foreign: false, left: false };
      const chain = shown.seed !== undefined ? [""] : shown.chain;
      if (this.from(shown, origin) === origin && this.own(chain, origin)) seen.ours = true;
      else {
        seen.foreign = true;
        if (seen.ours) seen.left = true;
      }
      state.set(shown.frame, seen);
    }
    const ours = new Set<Frame>();
    const left = new Set<Frame>();
    for (const [frame, seen] of state) {
      if (!seen.ours) continue;
      ours.add(frame);
      if (seen.left || this.detached.has(frame) || frame.page().isClosed()) left.add(frame);
    }
    return { ours, left };
  }

  /**
   * Reads the frames of the script's origin in the other pages of `page`'s group, each with
   * `read` (bounded by the caller): see the class.
   */
  async readGroup(
    page: Page,
    ownRead: Promise<unknown>,
    read: (frame: Frame) => Promise<Awaited<ReturnType<typeof frameItems>>>,
  ): Promise<GroupRead> {
    const out: GroupRead = { local: [], session: [], complete: true };
    const origin = await this.ready;
    if (origin === undefined) {
      out.complete = false;
      return out;
    }
    // A document with no origin of its own has no storage, and no other document is of its origin.
    if (origin === OPAQUE) return out;
    const pages = new Set(this.watched);
    await Promise.all([this.group?.known([...pages]), ...this.seeds]);
    const moved = new Set(this.shown.filter((s) => s.moved).map((s) => s.frame));
    // The frames to read now, by page: the top document of each other page (unless its URL gives
    // another origin), and each frame whose storage is apart from its top document's, unless its
    // origin is known to be another one.
    const toRead = new Map<Page, Frame[]>();
    for (const p of pages) {
      if (p.isClosed()) continue;
      const frames = p.frames().filter((frame) => {
        if (frame === page.mainFrame()) return false;
        const url = frame.url();
        // A top document is read unless its URL says it is of another origin, or of none (`data:`).
        if (!frame.parentFrame())
          return !/^data:/i.test(url) && (originOf(url) === undefined || originOf(url) === origin);
        const blank = isBlank(url);
        if (!blank && originOf(url) !== origin) return false;
        const known = blank && !moved.has(frame) ? this.group?.blankOrigin?.(frame) : undefined;
        if (known !== undefined && known !== origin) return false;
        const chain: string[] = [];
        for (let at: Frame | null = frame; at; at = at.parentFrame()) chain.push(at.url());
        return this.own(chain, origin);
      });
      if (frames.length) toRead.set(p, frames);
    }
    // A page or frame whose writes went unwatched counts when one of its frames showed a document of
    // the script's origin during the call, as the script's own page does: a write elsewhere is to
    // another origin's storage.
    const untrusted = new Set<Page>();
    const { ours } = this.history(origin);
    for (const target of this.writes?.unwatched ?? []) {
      if (target === page) untrusted.add(page);
      for (const frame of ours)
        if ("mainFrame" in target ? frame.page() === target : within(frame, target)) untrusted.add(frame.page());
    }
    const near = [...new Set([...pages, ...untrusted])].filter((p) => p !== page);
    const group = this.group ? await this.group.related(page, near) : new Set(near);
    group.add(page);
    // A page of the group with such writes may have held a value the read cannot see.
    for (const p of untrusted) if (group.has(p)) out.complete = false;
    const reads: Promise<void>[] = [];
    for (const [p, frames] of toRead) {
      if (!group.has(p)) continue;
      const dialog = p !== page && !!this.group?.dialog(p);
      // A dialog of a page whose every frame is of the script's origin holds them all: not
      // finished at once. Any other page with a dialog is read too, its top document included when
      // of the script's origin or blank, and a frame the dialog holds runs out its time. "Of the
      // script's origin" is judged by each frame's URL, so a blank frame (no origin in its URL)
      // sends its page down that path: safe, only slower (up to STORAGE_READ_MS).
      if (dialog && p.frames().every((frame) => originOf(frame.url()) === origin)) {
        out.complete = false;
        out.stalled ??= { page: p, dialog };
        continue;
      }
      for (const frame of frames)
        reads.push(
          read(frame).then((got) => {
            if (!got) {
              out.complete = false;
              if (p !== page) out.stalled ??= { page: p, dialog: !!this.group?.dialog(p) };
            } else if (got.origin === origin) {
              if (!got.local || !got.session) out.complete = false;
              out.local.push(...(got.local ?? []));
              out.session.push(...(got.session ?? []));
            }
          }),
        );
    }
    await Promise.all([ownRead, ...reads]);
    // Keep watching until the opener's reads finish too. A late group page had no read.
    const added = [...this.watched].filter((p) => !pages.has(p));
    if (added.length) {
      const group = this.group;
      const cutoff = group?.recheckCutoff?.();
      const checked = group?.known(added).then(() => group.related(page, added));
      const related = checked && (await (cutoff ? Promise.race([checked, cutoff]) : checked));
      if (!related || related.size || this.watched.size !== pages.size + added.length) out.complete = false;
    }
    for (const frame of this.history(origin).left) if (group.has(frame.page())) out.complete = false;
    // A window opened during the call may hold a value no read saw: it could write before it was
    // watched, and one whose first load has not answered has no page to read. Whether it is still
    // there to read is judged once the read is done.
    const opened = this.group?.openedIn?.(page, this.startedAt) ?? [];
    if (opened.length) {
      out.complete = false;
      out.opened = opened.every(Boolean) ? "closed" : "open";
    }
    return out;
  }

  /** Stops watching pages, frames and navigations: the read calls it, and the caller when none follows. */
  stop(): void {
    this.writes?.stop();
    this.context.off("page", this.onPage);
    this.page?.off("request", this.onRequest);
    this.page?.off("framenavigated", this.onCommit);
    this.page?.off("requestfailed", this.onFailed);
    this.page?.off("response", this.onResponse);
    this.page?.off("close", this.end);
    for (const off of this.unwatch.splice(0)) off();
  }

  /** Whether the read of `page` cannot cover what the script left on it: see the class. */
  left(page: Page | undefined): boolean {
    this.stop();
    return page !== this.page || !!page?.isClosed();
  }
}

/** `work`, or undefined once the storage read's limit has passed. */
async function bounded<T>(work: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), STORAGE_READ_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One kind of `page`'s web storage, or undefined when it cannot be read or the page is not of
 * origin `from`. A page that navigates meanwhile is read again once its next document has loaded,
 * if that document is of the same origin (it holds the same storage); one of another origin no
 * longer holds what the call left.
 * A document whose URL gives no origin and whose storage is refused (`data:`, a blank tab nobody
 * opened) has none to read: its scripts are refused it too.
 */
async function itemsOf(
  page: Page,
  kind: "localStorage" | "sessionStorage",
  from: string | undefined,
  over: () => boolean,
): Promise<Item[] | undefined> {
  if (originOf(page.url()) !== from) return undefined;
  for (let attempt = 0; attempt < 3 && !over() && !page.isClosed(); attempt++) {
    try {
      const items = await page[kind].items();
      return originOf(page.url()) === from ? items : undefined;
    } catch (error) {
      if (!/Execution context was destroyed/.test(String(error)))
        return from === undefined && originOf(page.url()) === undefined ? [] : undefined;
      if (originOf(page.url()) !== from) return undefined;
      await page.waitForLoadState("domcontentloaded").catch(() => {});
    }
  }
  return undefined;
}

interface Item {
  name: string;
  value: string;
}

/** What one read found: the cookies and the current page's web storage. */
export interface StorageSeen {
  cookies: StateCookie[];
  local: Item[];
  session: Item[];
  /**
   * Whether the page's web storage was read: false when the read ended without its items, or the
   * page script it follows left its page (`ScriptStart`).
   */
  complete: boolean;
  /** Another page of the script's group whose read did not finish. */
  stalled?: Stalled;
  /** Whether the read is incomplete only because a dialog held the page (`held` ended each read it missed). */
  held: boolean;
  /**
   * A window opened during the call kept the read from finishing, as it could write before it was
   * watched or had no page yet: `open` when one is still open after the read, `closed` when all
   * of them closed.
   */
  opened?: "open" | "closed";
}

export class StorageGuard {
  /** The strings to mask for each value read before, so a read of the same cookies costs no rule work. */
  private readonly known = new Map<string, readonly string[]>();
  private readonly patched = new WeakSet<BrowserContext>();
  /** The strings of the cookies, and of the web storage, as the last read that got them found them. */
  private cookieStrings: readonly string[] = [];
  private storageStrings: readonly string[] = [];

  constructor(private readonly redactor: Redactor) {}

  /**
   * Reads the cookies and the page's web storage; every value the rule masks joins the redactor.
   * `held`: resolves once a dialog that holds the page shows, which ends the storage read.
   * `scope`: where the page script the read follows started (`ScriptStart`).
   */
  async refresh(
    context: BrowserContext,
    page: Page | undefined,
    held?: Promise<void>,
    scope?: ScriptStart,
  ): Promise<StorageSeen> {
    let cookiesRead = true;
    const [cookies, { read, ...web }] = await Promise.all([
      (async () => (await context.cookies()) as unknown as StateCookie[])().catch(() => {
        cookiesRead = false;
        return [] as StateCookie[];
      }),
      webStorage(page, held, scope),
    ]);
    if (cookiesRead) {
      const found: string[] = [];
      for (const c of cookies)
        for (const s of this.strings(`c\u0000${c.httpOnly ? 1 : 0}\u0000${c.name}\u0000${c.value}`, () =>
          cookieMaskReason(c) ? secretStrings(c.value) : [],
        ))
          found.push(s);
      this.cookieStrings = found;
    }
    // Every string of the read, each where it came: the cookies, then localStorage and then
    // sessionStorage, each with what the script wrote there after what the read found.
    const stream = cookiesRead ? [...this.cookieStrings] : [];
    for (const i of [...web.local, ...web.session])
      for (const s of this.strings(`s\u0000${i.value}`, () => secretStrings(i.value))) stream.push(s);
    this.redactor.maskStream(stream, MASK);
    const stored: string[] = [];
    for (const i of read)
      for (const s of this.strings(`s\u0000${i.value}`, () => secretStrings(i.value))) stored.push(s);
    if (web.complete) this.storageStrings = stored;
    // The newest strings of the read are also kept masked until the next read (`maskLive`), oldest
    // first: what a half of the read that failed found the last time it succeeded (the cookies, or
    // the web storage of the last read that finished), then the cookies, then the web storage.
    const before = [...(cookiesRead ? [] : this.cookieStrings), ...(web.complete ? [] : this.storageStrings)];
    this.redactor.maskLive([...before, ...(cookiesRead ? this.cookieStrings : []), ...stored], MASK);
    return { cookies, ...web };
  }

  /**
   * A value's strings to mask, from the cache when it was read before. Forgetting a cached value
   * only costs working its strings out again: a read hands the redactor what it worked out.
   */
  private strings(key: string, strings: () => readonly string[]): readonly string[] {
    let found = this.known.get(key);
    if (!found) {
      found = strings();
      this.known.set(key, found);
      // A browser with many sites holds a few thousand cookies; forget the oldest past that.
      if (this.known.size > 8192)
        for (const k of this.known.keys()) if (this.known.delete(k) && this.known.size <= 4096) break;
    }
    return found;
  }

  /** A storage tool's result with its values masked by the rule (short and plain ones too). */
  maskResult(name: string, result: ToolResult, seen: StorageSeen): ToolResult {
    if (!STORAGE_READ_TOOLS.has(name)) return result;
    const mask = name.startsWith("browser_cookie_")
      ? (t: string) => {
          const masked = maskCookieText(t, seen.cookies);
          return name === "browser_cookie_list" ? listCookieLifetimes(masked, seen.cookies) : masked;
        }
      : (t: string) => maskWebStorageText(t, name.startsWith("browser_localstorage_") ? seen.local : seen.session);
    return {
      ...result,
      content: result.content.map((part) =>
        part.type === "text" ? { ...part, text: mask((part as { text: string }).text) } : part,
      ),
    };
  }

  /**
   * A storage write's arguments with each mask replaced by the value it hides, or why the write
   * is refused (a mask that stands for nothing here). Writes without a mask pass as they are.
   */
  async unmaskWrite(
    name: string,
    args: Record<string, unknown>,
    context: BrowserContext,
    page: Page | undefined,
  ): Promise<{ args: Record<string, unknown> } | { error: string }> {
    const written = args.value;
    if (typeof written !== "string" || !written.includes(MASK)) return { args };
    const refuse = (what: string) => ({
      error: `${name}: the value holds ${MASK}, which stands for a value this server hides, and ${what}. Write a value of your own, or leave this one as it is.`,
    });
    if (name === "browser_cookie_set") {
      let host = "";
      try {
        host = page ? new URL(page.url()).hostname : "";
      } catch {
        /* no page URL: the domain must be given */
      }
      const domain = typeof args.domain === "string" && args.domain ? args.domain : host;
      const path = typeof args.path === "string" && args.path ? args.path : "/";
      const cookies = (await context.cookies().catch(() => [])) as StateCookie[];
      const now = cookies.find(
        (c) => c.name === args.name && (c.domain === domain || c.domain === `.${domain}`) && c.path === path,
      );
      if (!now || written !== MASK) return refuse(`no cookie ${String(args.name)} of ${domain}${path} holds one`);
      return { args: { ...args, value: now.value } };
    }
    const key = String(args.key);
    const kind = name === "browser_localstorage_set" ? "localStorage" : "sessionStorage";
    const current = page ? await page[kind].getItem(key).catch(() => null) : null;
    const value = unmaskStorageValue(key, written, current);
    if (value === undefined) return refuse(`the ${kind} item "${key}" of this page holds no masked value there`);
    return { args: { ...args, value } };
  }

  /**
   * Restoring a storage state file that holds masks (browser_storage_state saved it masked)
   * takes each masked value from the browser's live state instead, so the restore keeps the
   * session rather than writing the mask into it. Done on the context itself, where upstream's
   * tool hands it the file.
   */
  patchRestore(context: BrowserContext): void {
    if (this.patched.has(context) || typeof context.setStorageState !== "function") return;
    this.patched.add(context);
    const restore = context.setStorageState.bind(context);
    type Arg = Parameters<BrowserContext["setStorageState"]>[0];
    (context as { setStorageState: (state: Arg) => Promise<void> }).setStorageState = async (state: Arg) => {
      const parsed = (typeof state === "string" ? JSON.parse(await readFile(state, "utf8")) : state) as StorageState;
      if (!stateHoldsMask(parsed)) return await restore(state);
      const live = (await context.storageState()) as unknown as StorageState;
      return await restore(unmaskStorageState(parsed, live).state as unknown as Arg);
    };
  }
}
