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
 * document instead, and a read takes those counts: it returns each document's count and sets it
 * to zero in the same step, in the page, so two reads never take the same input and a new
 * document has a counter of its own. An input is either sent or counted, never both, and either
 * way it is added once to the tab's total. The host keeps nothing per frame: only that total and
 * the live sessions.
 *
 * What is not seen: input while a call runs; input in a frame whose session could not be made
 * (the frame counts as no input, and the failure is logged once); input counted in a document
 * (before its binding) that is gone by the next read; input in Chrome's own controls (the address
 * bar, the tabs). A frame that does not answer within `READ_MS` is not waited for: what the page
 * took from it is added to the total when its answer comes, for the next read. Focus that a page
 * script moves, into a frame or anywhere else, is no input: it fires none of these events. A
 * frame the page removes with no input in it counts as no input.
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
 * Adds the listeners once per document, and takes what it counted itself: returns the count and
 * sets it to zero, in one step. Runs in the page; it must stay self-contained (its binding's name
 * is `BINDING`'s).
 */
function pageActivity(): ActivityReport {
  const KEY = "__turnoActivity";
  const SEND = "__turnoActivityInput";
  const w = window as unknown as Record<string, unknown>;
  const existing = w[KEY] as ActivityReport | undefined;
  if (existing) {
    const taken = { last: existing.last, count: existing.count };
    existing.last = 0;
    existing.count = 0;
    return taken;
  }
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

interface FrameNode {
  frame: { id: string; loaderId: string };
  childFrames?: FrameNode[];
}

/** The sessions of one tab and its total. */
interface Watch {
  /** The tab's own session; undefined once it failed. */
  top: Promise<CDPSession | undefined>;
  /** The session of each frame of another site, by the frame that is its target's root. */
  frames: Map<Frame, Promise<CDPSession | undefined>>;
  /** Every input of the tab, sent or taken from a document: how many and the latest (epoch ms). */
  total: ActivityReport;
  /** How many of `total` were handed out. */
  handed: number;
  /**
   * The read under way on each session: a session that stops answering has one, which the next
   * reads wait on instead of sending it more requests.
   */
  pending: Map<CDPSession, SessionRead>;
}

/**
 * A read of one session under way. It settles once, and then calls the reads waiting on it: a read
 * that stops waiting (`READ_MS`, a dialog) takes itself out, so a session that never answers holds
 * no more than this, however many reads came.
 */
interface SessionRead {
  waiters: Set<() => void>;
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
    if (!page || page.isClosed()) return;
    // What the tab counted up to now is handed out at once, before anything is awaited: an input
    // that comes in while this read runs, sent or taken from a document, is the person's and is
    // left for the next `since`. Input of the call that comes in late is older than the call's
    // end, and `since` only counts what came after the time it is given.
    // A page that shows a dialog gets no new session until it is answered.
    const watch = this.blocked(page) ? this.watches.get(page) : this.watch(page);
    if (watch) watch.handed = watch.total.count;
    await this.read(page);
  }

  /**
   * The person's input on `page` after `after` (epoch ms) that this reader has not handed out
   * yet: its latest time and how many, or undefined when there was none.
   */
  async since(page: Page | undefined, after: number): Promise<{ at: number; count: number } | undefined> {
    if (!page) return undefined;
    if (!(await this.read(page))) return undefined;
    const watch = this.watches.get(page);
    if (!watch) return undefined;
    const count = watch.total.count - watch.handed;
    watch.handed = watch.total.count;
    return count > 0 && watch.total.last > after ? { at: watch.total.last, count } : undefined;
  }

  /** The tab's watch, made on first use. */
  private watch(page: Page): Watch {
    const existing = this.watches.get(page);
    if (existing) return existing;
    const watch: Watch = {
      top: Promise.resolve(undefined),
      frames: new Map(),
      total: { last: 0, count: 0 },
      handed: 0,
      pending: new Map(),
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
    page.on("framedetached", (frame) => watch.frames.delete(frame));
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

  /**
   * Takes every document's own count into the tab's total, in parallel within `READ_MS`. False
   * when no read was made (the page is closed or shows a dialog, or one opened meanwhile).
   */
  private async read(page: Page): Promise<boolean> {
    if (page.isClosed() || this.blocked(page)) return false;
    const watch = this.watch(page);
    let timer: NodeJS.Timeout | undefined;
    // A dialog that opens while the read runs ends it: the page answers nothing until then.
    let onDialog: (() => void) | undefined;
    let dialog = false;
    /** This read's places in the sessions' waiters, taken out when it ends. */
    const waiting: { read: SessionRead; resume: () => void }[] = [];
    let over = false;
    const end = () => {
      over = true;
      for (const w of waiting) w.resume();
    };
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        end();
        resolve(undefined);
      }, READ_MS);
      onDialog = () => {
        dialog = true;
        end();
        resolve(undefined);
      };
      page.once("dialog", onDialog);
    });
    const within = <T>(work: Promise<T>) => Promise.race([work.catch(() => undefined), deadline]);
    try {
      const sessions = [watch.top, ...watch.frames.values()];
      await Promise.all(
        sessions.map(async (opening) => {
          const cdp = await within(opening);
          if (!cdp || over) return;
          const read = readSession(watch, cdp);
          // A place in the session's waiters, not a reaction on its promise: a session that
          // never answers gets nothing more from each read than this place, taken out below.
          await new Promise<void>((resume) => {
            waiting.push({ read, resume });
            read.waiters.add(resume);
            if (over) resume();
          });
        }),
      );
      return !dialog;
    } finally {
      for (const w of waiting) w.read.waiters.delete(w.resume);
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
      add(watch, { count: 1, last: Number.isFinite(at) ? at : 0 });
    });
    cdp.on("Page.frameNavigated", ({ frame }) => void bind(cdp, frame.id).catch(() => {}));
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

/**
 * Takes every document's own count on one session into the tab's total. While one such read is
 * under way on a session, it is the one returned: a session that stops answering gets no more
 * requests (one frame tree and one evaluate per document at most), however many reads wait on it.
 */
function readSession(watch: Watch, cdp: CDPSession): SessionRead {
  const pending = watch.pending.get(cdp);
  if (pending) return pending;
  const read: SessionRead = { waiters: new Set() };
  watch.pending.set(cdp, read);
  void (async () => {
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const ids: string[] = [];
    const walk = (node: FrameNode) => {
      ids.push(node.frame.id);
      for (const child of node.childFrames ?? []) walk(child);
    };
    walk(frameTree);
    await Promise.all(ids.map((id) => take(watch, cdp, id).catch(() => {})));
  })()
    .catch(() => {})
    .then(() => {
      watch.pending.delete(cdp);
      for (const resume of read.waiters) resume();
      read.waiters.clear();
    });
  return read;
}

/** Adds inputs to the tab's total. */
function add(watch: Watch, inputs: ActivityReport): void {
  watch.total.count += inputs.count;
  watch.total.last = Math.max(watch.total.last, inputs.last);
}

/**
 * Takes a frame's own count, from the listeners' world of its current document (made there, with
 * its binding, if the document has none yet), into the tab's total: as soon as it arrives, even
 * after the read stopped waiting for it, since the page has already set it to zero.
 */
async function take(watch: Watch, cdp: CDPSession, frameId: string): Promise<void> {
  const executionContextId = await bind(cdp, frameId);
  const { result } = await cdp.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: SOURCE,
    returnByValue: true,
  });
  const value = result.value as ActivityReport | undefined;
  if (!value || typeof value.count !== "number" || typeof value.last !== "number") return;
  if (value.count > 0) add(watch, value);
}
