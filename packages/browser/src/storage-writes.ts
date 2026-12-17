import type { CDPSession, Frame, Page } from "patchright-core";
import { OPENER_ASK_MS } from "./page-origin.js";

/**
 * How long the watch of a page open before the script may take to answer; the script starts once
 * every such watch has answered, so a page that answers within it has no write go unseen. Chrome
 * answers on the page's main thread, so a busy or deprioritized page answers late (one busy for
 * 500 ms answered in 448 ms). Measured on 8 cores, from asking to the answer:
 *
 * | load                                        | pages open before the script | pages opened during it |
 * | none                                        | 3 ms                         | p50 26 ms, max 51 ms   |
 * | 8 busy cores                                | max 20 ms                    | max 111 ms             |
 * | 10 Chrome test files on 6 workers + 8 cores | p99 107 ms, max 136 ms       | p99 190 ms             |
 *
 * In that last run one page open before the script answered at 302 ms, past the 300 ms this used
 * to be, as on loaded CI runners. 2 s is over six times the slowest measured; a page that has not
 * answered by then still counts as unwatched. A page opened during the script is unwatched anyway.
 */
export const WATCH_MS = 2_000;

/**
 * How much longer a watch may take once its page shows a dialog, a bound apart from `WATCH_MS`:
 * Chrome answers the watch on the page's main thread, which the page's own dialog holds until it
 * is answered, while a dialog of a frame of another site holds only that frame's. It must stay
 * well under the call watchdog's `DIALOG_GRACE_MS` (1 s, call-watchdog.ts): past it, the watchdog
 * answers the call with the dialog before the script starts. 300 ms is what every watch had before
 * `WATCH_MS`, under which pages whose frame showed a dialog answered.
 */
export const DIALOG_WATCH_MS = OPENER_ASK_MS;

/** For tests: the browser is taken not to answer the watch of a page whose URL holds this text. */
const UNWATCHED = process.env.TURNO_TEST_UNWATCHED;
/** For tests (`<ms>:<text>`): the watch of a page whose URL holds the text answers that much later. */
const SLOW = /^(\d+):(.+)$/.exec(process.env.TURNO_TEST_SLOW_WATCH ?? "");

/** An item a page or frame put in its web storage while watched. */
export interface Written {
  name: string;
  value: string;
  local: boolean;
}

type ItemEvent = { storageId: { isLocalStorage: boolean }; key: string; newValue: string };

/**
 * The web storage writes of the pages and frames it watches during a page script, from Chrome's
 * DOMStorage events, so a value the page removes or replaces before the read after the script is
 * still known. Chrome tells a write only to a session on the target that made it: a page, or a
 * frame under a frame of another site, which is a target of its own; a frame inside its page's
 * target is watched with the page. A write made before a target's watch answers goes unseen, so
 * `unwatched` holds each target whose watch failed or did not answer within `WATCH_MS`, and
 * each one first watched once the script runs: a page that opens during it, or a frame that
 * becomes a target of its own then, exists before turno can watch it. Chrome answers a watch on
 * the page's main thread, which a dialog holds: once a target's page shows a dialog, its watch has
 * `DIALOG_WATCH_MS` left, and counts as unwatched if it has not answered by then. A dialog of a
 * frame of another site holds only that frame's thread, so its page still answers within it, as
 * do the frames apart from the dialog's.
 */
export class StorageWrites {
  readonly written: Written[] = [];
  /** The pages and frames a write may have gone unseen in: see the class. */
  readonly unwatched = new Set<Page | Frame>();
  private readonly seen = new Set<Page | Frame>();
  private readonly watching: Promise<void>[] = [];
  private readonly sessions: CDPSession[] = [];
  private readonly watchDeadline = performance.now() + WATCH_MS;
  private stopped = false;
  private running = false;

  /** `dialog`: whether a page shows a dialog now (the host's record of the dialogs it saw open). */
  constructor(private readonly dialog: (page: Page) => boolean = () => false) {}

  watch(target: Page | Frame): void {
    if (this.seen.has(target)) return;
    this.seen.add(target);
    if (this.running) this.unwatched.add(target);
    const page = "mainFrame" in target ? target : target.page();
    const record = (e: ItemEvent) =>
      this.written.push({ name: e.key, value: e.newValue, local: e.storageId.isLocalStorage });
    const enabled = (async () => {
      if (UNWATCHED && page.url().includes(UNWATCHED)) return new Promise<void>(() => {});
      const cdp = await page.context().newCDPSession(target);
      if (this.stopped) return void cdp.detach().catch(() => {});
      this.sessions.push(cdp);
      cdp.on("DOMStorage.domStorageItemAdded", record);
      cdp.on("DOMStorage.domStorageItemUpdated", record);
      if (SLOW?.[2] && page.url().includes(SLOW[2])) await new Promise((r) => setTimeout(r, Number(SLOW[1])));
      await cdp.send("DOMStorage.enable");
    })().catch((error: Error) => {
      if (!/separate CDP session/.test(error.message)) return void this.unwatched.add(target);
      // A frame inside its page's target has no session of its own: the page's covers it. It is
      // asked again when it shows another document, which may be a target of its own.
      this.seen.delete(target);
      this.unwatched.delete(target);
    });
    const remaining = this.running ? OPENER_ASK_MS : this.watchDeadline - performance.now();
    if (remaining <= 0) return void this.unwatched.add(target);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, remaining);
    });
    let off = () => {};
    const blocked = new Promise<void>((resolve) => {
      let held: NodeJS.Timeout | undefined;
      const opened = () => {
        held ??= setTimeout(resolve, DIALOG_WATCH_MS);
      };
      if (this.dialog(page)) opened();
      else page.once("dialog", opened);
      off = () => {
        page.off("dialog", opened);
        clearTimeout(held);
      };
    });
    const missed = () => void this.unwatched.add(target);
    this.watching.push(
      Promise.race([enabled, late.then(missed), blocked.then(missed)]).then(() => {
        clearTimeout(timer);
        off();
      }),
    );
  }

  /** Waits for watches added during the wait too, without extending the initial deadline. */
  async ready(): Promise<void> {
    let count = 0;
    while (count < this.watching.length) {
      const batch = this.watching.slice(count);
      count += batch.length;
      await Promise.all(batch);
    }
    this.running = true;
  }

  stop(): void {
    this.stopped = true;
    for (const cdp of this.sessions.splice(0)) void cdp.detach().catch(() => {});
  }
}
