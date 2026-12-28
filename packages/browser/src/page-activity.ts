import type { CDPSession, Frame, Page } from "patchright-core";

/**
 * The person's own input in the agent's Chrome window: a click, a key or a scroll they make
 * between two calls of the agent, so the agent's next call waits instead of typing over them
 * (`live.ts`, the automatic pause).
 *
 * The browser cannot say who made an input: the agent's clicks and keys go through CDP and are
 * trusted events, like the person's. So the count is of trusted `pointerdown`, `keydown` and
 * `wheel` events, and the host only counts what came after the agent's last call ended (and after
 * the last pause), with no call running: each call ends with `arm`, which takes in what that call
 * did.
 *
 * Where it listens: the top document and every frame of the tab, frames of other sites included.
 * The tab has a CDP session of its own here, and so has each frame of another site (a target of
 * its own in Chrome), made as the frame commits its first document. On each one the listeners are
 * registered for every new document (`Page.addScriptToEvaluateOnNewDocument`), and run at once in
 * the documents already there, so a frame that appears between two calls is listened to before
 * anyone can click in it.
 *
 * Each input is sent out of the page as it happens, through a protocol binding added to the
 * listeners' world of each document as it commits (`Runtime.addBinding` with its
 * `executionContextId`): a click that makes its frame navigate, or that the page answers by
 * removing the frame, still counts, though the document it happened in is gone by the next read.
 * Until a document has the binding (a few ms after it commits), its listeners count in the
 * document instead, and a read sums those counts over the frames; a new document there starts
 * from zero. An input is either sent or counted, never both.
 *
 * What is not seen: input while a call runs; input in a frame whose session could not be made
 * (the frame counts as no input, and the failure is logged once); input counted in a document
 * (before its binding) that is gone, or does not answer within `READ_MS`, by the next read; input
 * in Chrome's own controls (the address bar, the tabs). Focus that a page script moves, into a
 * frame or anywhere else, is no input: it fires none of these events. A frame the page removes
 * with no input in it counts as no input.
 *
 * The listeners and the binding live in an isolated world of their own (`Page.createIsolatedWorld`
 * on these sessions), which shares the DOM with the page but none of its JavaScript: the page's
 * own scripts cannot see, call or remove them, and nothing is added to the DOM.
 * `Runtime.enable` is never sent: the binding's calls reach these sessions without it (measured on
 * Chrome; a binding added by context name instead of id is not installed without it).
 */

/** What one document reports: the latest trusted input (epoch ms, 0 when none) and how many. */
interface ActivityReport {
  last: number;
  count: number;
}

/**
 * Adds the listeners once per document and reports what it counted itself. Runs in the page; it
 * must stay self-contained (its binding's name is `BINDING`'s).
 */
function pageActivity(): ActivityReport {
  const KEY = "__turnoActivity";
  const SEND = "__turnoActivityInput";
  const w = window as unknown as Record<string, unknown>;
  const existing = w[KEY] as ActivityReport | undefined;
  if (existing) return { last: existing.last, count: existing.count };
  const state: ActivityReport = { last: 0, count: 0 };
  w[KEY] = state;
  const note = (e: Event) => {
    if (!e.isTrusted) return;
    const at = Date.now();
    const send = w[SEND];
    if (typeof send === "function") {
      try {
        send(String(at));
        return;
      } catch {
        // The binding went with its context: counted here instead.
      }
    }
    state.last = at;
    state.count++;
  };
  const options = { capture: true, passive: true } as const;
  for (const type of ["pointerdown", "keydown", "wheel"]) window.addEventListener(type, note, options);
  return { last: 0, count: 0 };
}

const SOURCE = `(${pageActivity.toString()})()`;

/** The isolated world the listeners run in, on the sessions made here. */
const WORLD = "turno-activity";

/** The binding each input is sent through, in that world only. */
const BINDING = "__turnoActivityInput";

/**
 * Longest a read may take, all frames together. A page that shows a dialog (alert, confirm,
 * prompt) runs no script, this one included, until someone answers it: an unbounded read would
 * hold the call that made it, and every later call, as long as the dialog stays open.
 */
const READ_MS = 750;

/** One frame's report, with the document it came from. */
interface FrameReport extends ActivityReport {
  frame: string;
  loader: string;
  cdp: CDPSession;
}

interface FrameNode {
  frame: { id: string; loaderId: string };
  childFrames?: FrameNode[];
}

/** The sessions of one tab and what was handed out per frame. */
interface Watch {
  /** The tab's own session; undefined once it failed. */
  top: Promise<CDPSession | undefined>;
  /** The session of each frame of another site, by the frame that is its target's root. */
  frames: Map<Frame, Promise<CDPSession | undefined>>;
  /** Per frame (CDP frame id): its document, the count already handed out, and its session. */
  counted: Map<string, { loader: string; count: number; cdp: CDPSession }>;
  /** The inputs the binding sent, in every frame: how many and the latest (epoch ms). */
  sent: ActivityReport;
  /** How many of `sent` were handed out. */
  sentHanded: number;
  /** Per read under way: the frames detached since it began, whose reports it drops. */
  reading: Set<Set<string>>;
}

/** Reads the person's input on a page, listening in every frame (see the top of the file). */
export class PageActivity {
  private readonly watches = new WeakMap<Page, Watch>();
  /** Frames whose session failed for a reason other than going away, logged once each. */
  private readonly logged = new WeakSet<Frame>();

  /**
   * `blocked` says when a page shows a dialog: no read is tried then. `log` takes the one line
   * written when a frame cannot be listened to.
   */
  constructor(
    private readonly blocked: (page: Page) => boolean = () => false,
    private readonly log: (line: string) => void = (line) => process.stderr.write(`turno-browser-mcp: ${line}\n`),
  ) {}

  /**
   * Listens on the page from now, if it did not yet, and takes in its current counts: called
   * after each call of the agent, so the agent's own input in that call is never taken for the
   * person's.
   */
  async arm(page: Page | undefined): Promise<void> {
    if (!page) return;
    const reports = await this.report(page);
    const watch = this.watches.get(page);
    if (!reports || !watch) return;
    for (const r of reports) watch.counted.set(r.frame, { loader: r.loader, count: r.count, cdp: r.cdp });
    // A session sends an input before it answers the read that follows: the call's own are in.
    watch.sentHanded = watch.sent.count;
  }

  /**
   * The person's input on `page` after `after` (epoch ms) that this reader has not handed out
   * yet: its latest time and how many, or undefined when there was none.
   */
  async since(page: Page | undefined, after: number): Promise<{ at: number; count: number } | undefined> {
    if (!page) return undefined;
    const reports = await this.report(page);
    const watch = this.watches.get(page);
    if (!reports || !watch) return undefined;
    let count = 0;
    let at = 0;
    for (const r of reports) {
      const seen = watch.counted.get(r.frame);
      // A new document starts counting from zero.
      const base = seen && seen.loader === r.loader && r.count >= seen.count ? seen.count : 0;
      watch.counted.set(r.frame, { loader: r.loader, count: r.count, cdp: r.cdp });
      const fresh = r.count - base;
      if (fresh <= 0 || r.last <= after) continue;
      count += fresh;
      at = Math.max(at, r.last);
    }
    const sent = watch.sent.count - watch.sentHanded;
    watch.sentHanded = watch.sent.count;
    if (sent > 0 && watch.sent.last > after) {
      count += sent;
      at = Math.max(at, watch.sent.last);
    }
    return count > 0 ? { at, count } : undefined;
  }

  /** The tab's watch, made on first use. */
  private watch(page: Page): Watch {
    const existing = this.watches.get(page);
    if (existing) return existing;
    const watch: Watch = {
      top: Promise.resolve(undefined),
      frames: new Map(),
      counted: new Map(),
      sent: { last: 0, count: 0 },
      sentHanded: 0,
      reading: new Set(),
    };
    watch.top = listen(watch, page.context().newCDPSession(page));
    this.watches.set(page, watch);
    void watch.top.then((cdp) => {
      if (!cdp) this.log("the person's input in this tab cannot be seen: its session failed");
    });
    // A frame of another site gets its session as it commits a document: measured on the devbox,
    // its listeners run 6 to 13 ms after the commit, and in the document already there. Nothing
    // holds the frame until then, since patchright exposes neither its utility-world init scripts
    // nor the child sessions it holds new targets on; a person cannot click a frame that has not
    // painted yet. Do not count a window blur into a frame instead: a page script that moves the
    // focus there fires the same blur (#975).
    page.on("framenavigated", (frame) => this.watchFrame(page, watch, frame));
    page.on("framedetached", (frame) => {
      const gone = watch.frames.get(frame);
      watch.frames.delete(frame);
      // The counts of the frames its session listened to go with it.
      void gone?.then((cdp) => {
        for (const [id, entry] of watch.counted) if (entry.cdp === cdp) watch.counted.delete(id);
      });
    });
    for (const frame of page.frames()) this.watchFrame(page, watch, frame);
    return watch;
  }

  /** Makes the session of a frame that is a target of its own, or again when its target changed. */
  private watchFrame(page: Page, watch: Watch, frame: Frame): void {
    if (frame === page.mainFrame() || page.isClosed()) return;
    const previous = watch.frames.get(frame);
    const made = (async () => {
      const old = await previous;
      // The same target still answers: its listeners already cover the frame's new document.
      if (
        old &&
        (await old.send("Page.getFrameTree").then(
          () => true,
          () => false,
        ))
      )
        return old;
      try {
        return await listen(watch, page.context().newCDPSession(frame), true);
      } catch (error) {
        const message = (error as Error).message;
        // A frame inside its parent's target has none of its own: the parent's listeners cover it.
        // A frame that went away meanwhile has nothing to listen to.
        if (!/separate CDP session|detached|closed/i.test(message) && !this.logged.has(frame)) {
          this.logged.add(frame);
          this.log(`the person's input in a frame of ${originOf(frame.url())} cannot be seen: ${message}`);
        }
        return undefined;
      }
    })();
    watch.frames.set(frame, made);
    void made.then((cdp) => {
      if (!cdp && watch.frames.get(frame) === made) watch.frames.delete(frame);
    });
  }

  /** Every frame's report, read in parallel within `READ_MS`; a frame that does not answer is left out. */
  private async report(page: Page): Promise<FrameReport[] | undefined> {
    if (page.isClosed() || this.blocked(page)) return undefined;
    const watch = this.watch(page);
    let timer: NodeJS.Timeout | undefined;
    // A dialog that opens while the read runs ends it: the page answers nothing until then.
    let onDialog: (() => void) | undefined;
    let dialog = false;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), READ_MS);
      onDialog = () => {
        dialog = true;
        resolve(undefined);
      };
      page.once("dialog", onDialog);
    });
    const within = <T>(work: Promise<T>) => Promise.race([work.catch(() => undefined), deadline]);
    // A frame detached while the read runs may have answered already: its report is dropped.
    const gone = new Set<string>();
    watch.reading.add(gone);
    try {
      const sessions = [watch.top, ...watch.frames.values()];
      const answered = await Promise.all(
        sessions.map(async (opening) => {
          const cdp = await within(opening);
          if (!cdp) return undefined;
          const tree = await within(cdp.send("Page.getFrameTree"));
          if (!tree) return undefined;
          const nodes: FrameNode[] = [];
          const walk = (node: FrameNode) => {
            nodes.push(node);
            for (const child of node.childFrames ?? []) walk(child);
          };
          walk(tree.frameTree);
          const read = await Promise.all(nodes.map((node) => within(readFrame(cdp, node.frame))));
          const listed = new Set(nodes.map((node) => node.frame.id));
          return { cdp, listed, reports: read.filter((r): r is FrameReport => r !== undefined) };
        }),
      );
      if (dialog) return undefined;
      const reports: FrameReport[] = [];
      for (const session of answered) {
        if (!session) continue;
        // Only frames in the session's frame tree now are kept: a detach that came before the
        // read began, or while it ran, leaves no entry behind.
        for (const [id, entry] of watch.counted)
          if (entry.cdp === session.cdp && (!session.listed.has(id) || gone.has(id))) watch.counted.delete(id);
        for (const r of session.reports) if (!gone.has(r.frame)) reports.push(r);
      }
      return reports;
    } finally {
      watch.reading.delete(gone);
      clearTimeout(timer);
      if (onDialog) page.off("dialog", onDialog);
    }
  }
}

/** A frame's origin for the log: never its path or query. */
function originOf(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? "an opaque origin" : origin;
  } catch {
    return "an unknown origin";
  }
}

/**
 * Registers the listeners for every new document of the session's target, runs them in the
 * current ones, and adds the binding to each document as it commits.
 */
async function listen(watch: Watch, opening: Promise<CDPSession>, rethrow = false): Promise<CDPSession | undefined> {
  try {
    const cdp = await opening;
    cdp.on("Runtime.bindingCalled", ({ name, payload }) => {
      if (name !== BINDING) return;
      const at = Number(payload);
      watch.sent.count++;
      if (Number.isFinite(at)) watch.sent.last = Math.max(watch.sent.last, at);
    });
    cdp.on("Page.frameNavigated", ({ frame }) => void bind(cdp, frame.id).catch(() => {}));
    cdp.on("Page.frameDetached", ({ frameId }) => {
      watch.counted.delete(frameId);
      for (const gone of watch.reading) gone.add(frameId);
    });
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: SOURCE, worldName: WORLD, runImmediately: true });
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const ids: string[] = [];
    const walk = (node: FrameNode) => {
      ids.push(node.frame.id);
      for (const child of node.childFrames ?? []) walk(child);
    };
    walk(frameTree);
    await Promise.all(ids.map((id) => bind(cdp, id).catch(() => {})));
    return cdp;
  } catch (error) {
    if (rethrow) throw error;
    return undefined;
  }
}

/** Adds the binding to the listeners' world of a frame's current document; returns that world. */
async function bind(cdp: CDPSession, frameId: string): Promise<number> {
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId, worldName: WORLD });
  await cdp.send("Runtime.addBinding", { name: BINDING, executionContextId });
  return executionContextId;
}

/** One frame's counts, from the listeners' world (made there, with its binding, if the document has none yet). */
async function readFrame(cdp: CDPSession, frame: { id: string; loaderId: string }): Promise<FrameReport | undefined> {
  const executionContextId = await bind(cdp, frame.id);
  const { result } = await cdp.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: SOURCE,
    returnByValue: true,
  });
  const value = result.value as ActivityReport | undefined;
  if (!value || typeof value.count !== "number" || typeof value.last !== "number") return undefined;
  return { frame: frame.id, loader: frame.loaderId, last: value.last, count: value.count, cdp };
}
