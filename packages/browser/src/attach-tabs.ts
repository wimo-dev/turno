import type { BrowserContext, Page } from "patchright-core";
import type { UpstreamContext, UpstreamTab } from "./upstream.js";

/**
 * Attach mode: what upstream's tabs do to the pages of the person's own Chrome, held to the tabs
 * the agent works in (its own, and the person's tabs it selected with `browser_tabs` select).
 *
 * Upstream makes a tab (`tab.ts`) of every page in the browser context and listens to each:
 *
 * - `filechooser`: while a page has a listener, Playwright intercepts the page's file chooser, so
 *   a "Choose file" dialog the person opens in a tab of theirs would wait for the agent instead of
 *   opening;
 * - console: every message goes to the session's console log file (`.playwright-mcp/console-*.log`).
 *
 * On a tab of the person's the agent does not work in, the file chooser listener comes off and
 * console messages are dropped. Both come back once the agent works in the tab.
 *
 * Downloads: attach mode connects with `noDefaults` (`engine-attach.ts`), so Chrome keeps its own
 * download settings for every tab and saves the agent's downloads where it saves the person's.
 * Playwright hears of none then, so each tab the agent works in reports the downloads it starts
 * (`Page.downloadWillBegin` on a CDP session of that tab) for the next tool result.
 */
export class AttachTabs {
  private readonly quieted = new WeakSet<UpstreamTab>();
  /** The file chooser listener taken off each of the person's tabs, to put back when the agent works there. */
  private readonly choosers = new WeakMap<Page, (...args: unknown[]) => void>();
  private readonly watched = new WeakSet<Page>();
  private downloads: Download[] = [];

  constructor(
    private readonly tabs: UpstreamContext,
    private readonly context: BrowserContext,
    /** True for a page the agent works in: its own, or one of the person's it selected. */
    private readonly works: (page: Page) => boolean,
  ) {
    // Each tab is held from the moment upstream makes it, before it reads the console messages
    // Chrome kept for its page: install this before upstream builds its tab list (the first `newTab`).
    const created = tabs._onPageCreated.bind(tabs);
    tabs._onPageCreated = (page, isolatedContext) => {
      created(page, isolatedContext);
      const tab = tabs.tabs().find((t) => t.page === page);
      if (tab) this.updateTab(tab);
    };
  }

  /** Brings every tab in line with whether the agent works in it. Call it when that may have changed. */
  update(): void {
    for (const tab of this.tabs.tabs()) this.updateTab(tab);
  }

  private updateTab(tab: UpstreamTab): void {
    this.quiet(tab);
    const page = tab.page;
    if (page.isClosed()) return;
    const chooser = this.choosers.get(page);
    if (!this.works(page)) {
      if (!chooser) this.takeChooser(tab);
      return;
    }
    if (chooser) {
      this.choosers.delete(page);
      page.on("filechooser", chooser);
    }
    this.watchDownloads(page);
  }

  /** The downloads the agent's tabs started since the last call, once. */
  takeDownloads(): Download[] {
    const taken = this.downloads;
    this.downloads = [];
    return taken;
  }

  /** Console messages of a tab reach upstream's log only while the agent works in the tab. */
  private quiet(tab: UpstreamTab): void {
    if (this.quieted.has(tab)) return;
    this.quieted.add(tab);
    const handle = tab._handleConsoleMessage.bind(tab);
    tab._handleConsoleMessage = (message) => {
      if (this.works(tab.page)) handle(message);
    };
  }

  private takeChooser(tab: UpstreamTab): void {
    const listener = tab._disposables.find((d) => d.emitter === tab.page && d.eventName === "filechooser");
    if (!listener) return;
    // With no listener left, Playwright stops intercepting the page's file chooser.
    tab.page.off("filechooser", listener.handler);
    this.choosers.set(tab.page, listener.handler);
  }

  private watchDownloads(page: Page): void {
    if (this.watched.has(page)) return;
    this.watched.add(page);
    void (async () => {
      const session = await this.context.newCDPSession(page);
      session.on("Page.downloadWillBegin", (event) => {
        this.downloads.push({ url: event.url, name: event.suggestedFilename });
      });
      await session.send("Page.enable");
    })().catch(() => {});
  }
}

export interface Download {
  url: string;
  name: string;
}

/** What a result says of the downloads the agent started in attach mode. */
export function downloadsNote(downloads: readonly Download[]): string {
  const lines = downloads.map((d) => `- ${d.name ? `"${d.name}" from ` : ""}${d.url}`);
  return [
    ...lines,
    "Chrome saved this where it saves the person's own downloads (its download folder, or where it asks them), not in the agent's output folder; chrome://downloads lists it.",
  ].join("\n");
}
