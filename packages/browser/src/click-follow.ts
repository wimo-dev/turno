import type { Page } from "patchright-core";
import { type UpstreamTool, upstream } from "./upstream.js";

// browser_click with `follow`: the session moves to the tab the click opened.
type Handle = (context: object, params: Record<string, unknown>, response: unknown, signal?: AbortSignal) => unknown;
type Tabs = { tabs(): { page: Page }[]; currentTab(): { page: Page } | undefined };
type Context = Tabs & { selectTab(index: number): Promise<unknown>; closeTab(index: number): Promise<unknown> };

/** How long a click with `follow` waits for a tab once the click itself is done. */
const FOLLOW_WAIT_MS = 2_000;

/** The tabs a click with `follow` moved its session to: tabs it opened, as a new tab is. */
export const followedTabs = new WeakSet<Page>();

/** `closePrevious` in attach mode, where the tab the click comes from can be the person's. */
export const CLOSE_PREVIOUS_ATTACH =
  "browser_click closePrevious is refused in attach mode: the tab the click comes from can be one of the person's own, and turno never closes those. Click with follow alone, then close a tab the agent opened with browser_tabs close.";

/** `closePrevious` with shared tabs, from a tab the session did not open. */
export const CLOSE_PREVIOUS_SHARED =
  'browser_click closePrevious is refused: the tab the click comes from is not one this session opened (the person\'s, or another session\'s), and with "sharing": "tabs" turno closes only those. Click with follow alone.';

const indexOf = (context: Tabs, page: Page) => context.tabs().findIndex((t) => t.page === page);

/** What browser_click's description adds to upstream's. */
export const LATER_CHANGE =
  " A change the page makes later on a timer may not be in the result: wait for it with browser_wait_for.";

/** The stock tools with browser_click's `follow` and `closePrevious`, and a word in its description on later changes. */
export function clickFollowTools<T extends UpstreamTool>(tools: readonly T[]): T[] {
  const { z } = upstream().utils;
  return tools.map((tool) => {
    if (tool.schema.name !== "browser_click") return tool;
    const original = (tool as unknown as { handle: Handle }).handle;
    const handle: Handle = async (context, params, response, signal) => {
      const { follow, closePrevious, ...click } = params;
      if (closePrevious && !follow) throw new Error("browser_click closePrevious goes with follow: true");
      const c = context as Context;
      const from = follow ? c.currentTab()?.page : undefined;
      if (!from) {
        await original(context, click, response, signal);
        return;
      }
      // A tab this tab opens (a link to a new tab, window.open), not any tab that shows meanwhile.
      let opened: Page | undefined;
      let heard = () => {};
      const shown = new Promise<void>((resolve) => (heard = resolve));
      const listener = (page: Page) => {
        opened ??= page;
        heard();
      };
      from.on("popup", listener);
      try {
        await original(context, click, response, signal);
        let timer: NodeJS.Timeout | undefined;
        const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, FOLLOW_WAIT_MS)));
        await Promise.race([shown, waited]).finally(() => clearTimeout(timer));
      } finally {
        from.off("popup", listener);
      }
      const r = response as { addTextResult(text: string): void };
      const to = opened ? indexOf(c, opened) : -1;
      if (to < 0) {
        const at = indexOf(c, from);
        r.addTextResult(
          `No tab opened within ${FOLLOW_WAIT_MS / 1000} s of the click, so this session stays on tab ${at} (${from.url()}).`,
        );
        return;
      }
      await c.selectTab(to);
      followedTabs.add(opened!);
      const lines = [`Now on tab ${to} (${opened!.url()}), the tab the click opened.`];
      if (closePrevious && !from.isClosed()) {
        const url = from.url();
        await c.closeTab(indexOf(c, from));
        lines.push(`Closed the tab the click came from (${url}); the new one is tab ${indexOf(c, opened!)}.`);
      }
      r.addTextResult(lines.join("\n"));
    };
    const options = {
      follow: z.boolean().optional().describe("Switch to the tab the click opens; with none within 2 s, stay"),
      closePrevious: z.boolean().optional().describe("With follow, close the tab the click came from"),
    };
    // The result shows the page once the click's own changes settle (`action-wait.ts`).
    const description = `${tool.schema.description}${LATER_CHANGE}`;
    return {
      ...tool,
      schema: { ...tool.schema, description, inputSchema: tool.schema.inputSchema.extend(options) },
      handle,
    };
  });
}
