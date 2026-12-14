import { readFile } from "node:fs/promises";
import type { BrowserContext, Frame, Page, Request } from "patchright-core";
import { originOf } from "./page-origin.js";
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
/** Longest the read waits for a page script's navigation of its own origin to commit, as a stock navigation would. */
const COMMIT_MS = 60_000;

/**
 * The page's localStorage and sessionStorage items, or none when they cannot be read in time or
 * `held` resolves first: a dialog that holds the page's scripts holds the read with them, so the
 * read would only run out its time. `complete` says whether both were read; the next call reads
 * them again. After a page script (`scope`), the pages it opened are read too, each of its own
 * origin.
 */
async function webStorage(
  page: Page | undefined,
  held?: Promise<void>,
  scope?: ScriptStart,
): Promise<{ local: Item[]; session: Item[]; complete: boolean }> {
  if (!page || page.isClosed())
    return { local: [], session: [], complete: !scope?.left(page) && !scope?.opened.length };
  const read = async (target: Page, kind: "localStorage" | "sessionStorage", from: string | undefined) => {
    let timer: NodeJS.Timeout | undefined;
    let over = false;
    try {
      return await Promise.race([
        itemsOf(target, kind, from, () => over),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), STORAGE_READ_MS);
        }),
        ...(held ? [held.then(() => undefined)] : []),
      ]);
    } finally {
      over = true;
      clearTimeout(timer);
    }
  };
  const both = (target: Page, from: string | undefined) =>
    Promise.all([read(target, "localStorage", from), read(target, "sessionStorage", from)]);
  let own = await both(page, scope ? scope.origin : originOf(page.url()));
  // A page the script sent to its own origin (a form post, a reload) is read once the new
  // document commits: until then the read can stall, for as long as the server takes to answer.
  const commit = own.includes(undefined) && page === scope?.page ? scope.committing() : undefined;
  if (commit) {
    let timer: NodeJS.Timeout | undefined;
    const done = await Promise.race([
      commit.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), COMMIT_MS);
      }),
      ...(held ? [held.then(() => false as const)] : []),
    ]).finally(() => clearTimeout(timer));
    if (done && !page.isClosed()) own = await both(page, scope?.origin);
  }
  const left = scope?.left(page) ?? false;
  const opened = await Promise.all(
    (scope?.opened ?? []).map(async (p) =>
      p.isClosed() || (await scope?.moved(p)) ? [undefined, undefined] : both(p, originOf(p.url())),
    ),
  );
  const reads = [own, ...opened];
  return {
    local: reads.flatMap(([local]) => local ?? []),
    session: reads.flatMap(([, session]) => session ?? []),
    complete: !left && reads.every(([local, session]) => local !== undefined && session !== undefined),
  };
}

/**
 * Where a page script started, for the read after it: that read is complete only on the same
 * page, still open and of the origin the script started on, its main frame sent nowhere else
 * meanwhile (a navigation to another origin counts as soon as it starts, even when a later one
 * brings the page back to its origin), and on each page that opened before
 * the read ends, still open and of one origin all along (a popup keeps its own sessionStorage,
 * and it can close or move to another site before the read). A page with an opener starts with a
 * blank document of its opener's origin that the opener can write to, and a blank document is of
 * the origin of the page that opened it, so a popup that shows another site counts as moved.
 * The watcher listens to the whole browser context, not to the `popup` event of the script's tab:
 * a page that a page the script opened opens in turn is a popup of that page, not of the
 * script's. So a page another session opens meanwhile counts too, and can withhold this result.
 */
export class ScriptStart {
  readonly origin: string | undefined;
  /** The pages that opened since the script started, until the read stops watching. */
  readonly opened: Page[] = [];
  /** The URLs each opened page's main frame showed while watched. */
  private readonly shown = new Map<Page, string[]>();
  private readonly unwatch: (() => void)[] = [];
  /**
   * The last navigation of the page's main frame since the script started, when it goes to the
   * page's own origin, `request` its latest redirect hop: `ended` resolves once it commits a
   * document at that hop's URL, fails, ends without a document (a 204, a download) or the page
   * closes. A redirect's response does not end it: the next hop carries the wait on.
   */
  private pending: { request: Request; ended: Promise<void>; end: () => void } | undefined;
  /** Whether the page's main frame started a navigation to another origin: see the class. */
  private away = false;
  private readonly onRequest = (request: Request) => {
    if (!request.isNavigationRequest() || request.frame() !== this.page?.mainFrame()) return;
    const home = originOf(request.url()) === this.origin;
    if (home && this.pending && request.redirectedFrom() === this.pending.request) {
      this.pending.request = request;
      return;
    }
    this.pending?.end();
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    if (!home) this.away = true;
    this.pending = home ? { request, ended, end } : undefined;
  };
  private readonly onRequestEnd = (request: Request) => {
    if (request !== this.pending?.request) return;
    if (request.failure()) return this.pending.end();
    // Chrome finishes a redirect's request before the next hop's starts: that hop goes on.
    void request
      .response()
      .then((r) => r?.status() ?? 0)
      .catch(() => 0)
      .then((status) => {
        if (request === this.pending?.request && (status < 300 || status > 399)) this.pending.end();
      });
  };
  private readonly onCommit = (frame: Frame) => {
    const bare = (url: string) => url.split("#")[0];
    // A same-document change (pushState, a fragment) commits no new document.
    if (frame === this.page?.mainFrame() && this.pending && bare(frame.url()) === bare(this.pending.request.url()))
      this.pending.end();
  };
  private readonly onClose = () => this.pending?.end();
  private readonly onPage = (page: Page) => {
    this.opened.push(page);
    const urls = [page.url()];
    this.shown.set(page, urls);
    const onNavigated = (frame: Frame) => {
      if (frame === page.mainFrame()) urls.push(frame.url());
    };
    page.on("framenavigated", onNavigated);
    this.unwatch.push(() => page.off("framenavigated", onNavigated));
  };

  /** Whether opened `page` showed documents of more than one origin: see the class. */
  async moved(page: Page): Promise<boolean> {
    const opener = await page.opener().catch(() => null);
    const from = opener === this.page ? this.origin : opener ? originOf(opener.url()) : undefined;
    const of = (url: string) =>
      url === "" || url === "about:blank" || url === "about:srcdoc" ? from : (originOf(url) ?? `opaque ${url}`);
    const urls = [...(this.shown.get(page) ?? []), page.url()];
    return new Set([...(opener ? [from] : []), ...urls.map(of)]).size > 1;
  }

  constructor(
    private readonly context: BrowserContext,
    readonly page: Page | undefined,
  ) {
    this.origin = page ? originOf(page.url()) : undefined;
    context.on("page", this.onPage);
    if (!page) return;
    page.on("request", this.onRequest);
    this.unwatch.push(() => page.off("request", this.onRequest));
    page.on("requestfinished", this.onRequestEnd);
    this.unwatch.push(() => page.off("requestfinished", this.onRequestEnd));
    page.on("requestfailed", this.onRequestEnd);
    this.unwatch.push(() => page.off("requestfailed", this.onRequestEnd));
    page.on("framenavigated", this.onCommit);
    this.unwatch.push(() => page.off("framenavigated", this.onCommit));
    page.on("close", this.onClose);
    this.unwatch.push(() => page.off("close", this.onClose));
  }

  /**
   * Once the navigation of the page to its own origin that the script started commits or ends:
   * undefined when there is none (a navigation to another origin is none either).
   */
  committing(): Promise<void> | undefined {
    return this.pending?.ended;
  }

  /** Stops watching for pages that open: the read calls it, and the caller when none follows. */
  stop(): void {
    this.context.off("page", this.onPage);
    for (const off of this.unwatch.splice(0)) off();
  }

  /** Whether the read of `page` cannot cover what the script left on it: see the class. */
  left(page: Page | undefined): boolean {
    this.stop();
    return page !== this.page || !!page?.isClosed() || this.away;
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
}

export class StorageGuard {
  /** The strings to mask for each value read before, so a read of the same cookies costs no rule work. */
  private readonly known = new Map<string, readonly string[]>();
  private readonly patched = new WeakSet<BrowserContext>();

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
    const [cookies, web] = await Promise.all([
      (async () => (await context.cookies()) as unknown as StateCookie[])().catch(() => [] as StateCookie[]),
      webStorage(page, held, scope),
    ]);
    for (const c of cookies)
      this.mask(`c\u0000${c.httpOnly ? 1 : 0}\u0000${c.name}\u0000${c.value}`, () =>
        cookieMaskReason(c) ? secretStrings(c.value) : [],
      );
    for (const i of [...web.local, ...web.session]) this.mask(`s\u0000${i.value}`, () => secretStrings(i.value));
    return { cookies, ...web };
  }

  /** Hands a value's strings to the redactor (again: the ones still in the browser go last). */
  private mask(key: string, strings: () => readonly string[]): void {
    let found = this.known.get(key);
    if (!found) {
      found = strings();
      this.known.set(key, found);
      // A browser with many sites holds a few thousand cookies; forget the oldest past that.
      if (this.known.size > 8192)
        for (const k of this.known.keys()) if (this.known.delete(k) && this.known.size <= 4096) break;
    }
    for (const s of found) this.redactor.addMasked(s, MASK);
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
