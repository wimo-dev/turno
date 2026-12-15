import type { CDPSession, Frame, Page } from "patchright-core";
import { OPENER_ASK_MS } from "./page-origin.js";

/** For tests: the browser is taken not to answer the watch of a page whose URL holds this text. */
const UNWATCHED = process.env.TURNO_TEST_UNWATCHED;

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
 * `unwatched` holds each target whose watch failed or did not answer within `OPENER_ASK_MS`, and
 * each one first watched once the script runs: a page that opens during it, or a frame that
 * becomes a target of its own then, exists before turno can watch it.
 */
export class StorageWrites {
  readonly written: Written[] = [];
  /** The pages and frames a write may have gone unseen in: see the class. */
  readonly unwatched = new Set<Page | Frame>();
  private readonly seen = new Set<Page | Frame>();
  private readonly watching: Promise<void>[] = [];
  private readonly sessions: CDPSession[] = [];
  private readonly watchDeadline = performance.now() + OPENER_ASK_MS;
  private stopped = false;
  private running = false;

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
    this.watching.push(
      Promise.race([enabled, late.then(() => this.unwatched.add(target))]).then(() => clearTimeout(timer)),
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
