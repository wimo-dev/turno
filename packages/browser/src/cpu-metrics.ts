import type { CDPSession, Page } from "patchright-core";

/**
 * The CPU one tool call cost its tab (`_meta.metrics`): Chrome's DevTools `Performance.getMetrics`
 * before and after the call, and the long tasks (over 50 ms) the page ran meanwhile, which Chrome
 * buffers for every page (up to 200). Script, layout and style time are the tab's; the main
 * thread's busy time and the JS heap are its renderer process's, every tab in it. Only Chrome has
 * that domain: other engines get a message that says so.
 * DURATIONS: the getMetrics durations (seconds) of the tab itself.
 */
const DURATIONS = { ScriptDuration: "script", LayoutDuration: "layout", RecalcStyleDuration: "style" };

/** The page's buffered long tasks ([start, duration]), and the document's time origin and now. */
type Tasks = { origin: number; now: number; tasks: [number, number][] };
type Mark = Tasks & { metrics: Map<string, number> };

const LONG_TASKS = (): Tasks => {
  const o = new PerformanceObserver(() => {});
  o.observe({ type: "longtask", buffered: true });
  const tasks = o.takeRecords().map((e): [number, number] => [e.startTime, e.duration]);
  o.disconnect();
  return { origin: performance.timeOrigin, now: performance.now(), tasks };
};

const ms = (seconds: number) => `${Math.round(seconds * 1000)} ms`;

class Unanswered extends Error {}

/** `work` within 2 s: a dialog holds the page, and then neither DevTools nor its scripts answer. */
async function within<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const held = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new Unanswered("the page did not answer within 2 s (a dialog holds it)")), 2000);
  });
  return Promise.race([work, held]).finally(() => clearTimeout(timer));
}

export class CpuMeter {
  private constructor(
    private readonly page: Page,
    private readonly cdp: CDPSession | undefined,
    private readonly before: Mark | Error,
  ) {}

  /**
   * Starts measuring `page`; throws a message naming `engine` when the browser has no Performance
   * domain. A page that does not answer (a dialog) still lets the call run: its report says so.
   */
  static async start(page: Page, engine: string): Promise<CpuMeter> {
    const refuse = (why: string) =>
      new Error(`CPU metrics need Chrome (its DevTools Performance domain), and this browser runs on ${engine}${why}`);
    if (engine === "camoufox" || engine === "lightpanda") throw refuse("");
    const opening = page.context().newCDPSession(page);
    let cdp: CDPSession;
    try {
      cdp = await within(opening);
    } catch (err) {
      if (!(err instanceof Unanswered)) throw refuse(`: ${(err as Error).message.split("\n")[0]}`);
      // It may still open: then it closes at once.
      void opening.then((late) => late.detach()).catch(() => {});
      return new CpuMeter(page, undefined, err);
    }
    const before = await within(cdp.send("Performance.enable").then(() => CpuMeter.mark(page, cdp))).catch(
      (err: Error) => err,
    );
    return new CpuMeter(page, cdp, before);
  }

  private static async mark(page: Page, cdp: CDPSession): Promise<Mark> {
    const { metrics } = (await cdp.send("Performance.getMetrics")) as { metrics: { name: string; value: number }[] };
    return { metrics: new Map(metrics.map((m) => [m.name, m.value])), ...(await page.evaluate(LONG_TASKS)) };
  }

  /** Lets go of the DevTools session (not waited for: a dialog may hold its answer). */
  detach(): void {
    void this.cdp?.detach().catch(() => {});
  }

  /** The `### CPU` section for the call that ran since `start`; it ends the meter. */
  async report(): Promise<string> {
    try {
      const before = this.before;
      if (before instanceof Error) throw before;
      const after = await within(CpuMeter.mark(this.page, this.cdp!));
      const b = before.metrics;
      // A renderer that started during the call (a navigation to another site) counts from zero.
      const restarted = (after.metrics.get("TaskDuration") ?? 0) < (b.get("TaskDuration") ?? 0);
      const delta = (name: string) => (after.metrics.get(name) ?? 0) - (restarted ? 0 : (b.get(name) ?? 0));
      // Another document: its long tasks all came during the call.
      const samePage = after.origin === before.origin;
      const tasks = after.tasks.filter(([start]) => !samePage || start >= before.now).map(([, d]) => d / 1000);
      const heap = delta("JSHeapUsedSize") / 1_048_576;
      return [
        "### CPU",
        `- the tab: ${Object.entries(DURATIONS)
          .map(([n, label]) => `${label} ${ms(delta(n))}`)
          .join(", ")}`,
        tasks.length
          ? `- long tasks: ${tasks.length}, longest ${ms(Math.max(...tasks))}, ${ms(tasks.reduce((a, d) => a + d, 0))} in all`
          : "- long tasks: none",
        `- its renderer process, every tab in it: main thread busy ${ms(delta("TaskDuration"))}, JS heap ${heap >= 0 ? "+" : ""}${heap.toFixed(1)} MB${restarted ? ", a renderer the page moved to" : ""}`,
      ].join("\n");
    } catch (err) {
      return `### CPU\n- not measured: ${(err as Error).message.split("\n")[0]}`;
    } finally {
      this.detach();
    }
  }
}
