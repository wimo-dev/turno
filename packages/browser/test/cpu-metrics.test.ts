import type { Page } from "patchright-core";
import { describe, expect, it, vi } from "vitest";
import { CpuMeter } from "../src/cpu-metrics.js";

type Tasks = { origin: number; now: number; tasks: [number, number][] };

/** A page whose CDP answers `metrics` in turn, and whose long tasks read `longTasks` in turn. */
function fakePage(metrics: Record<string, number>[], longTasks: Tasks[]): Page {
  let m = 0;
  const values = () => Object.entries(metrics[Math.min(m++, metrics.length - 1)]!);
  const cdp = {
    send: async (method: string) =>
      method === "Performance.getMetrics" ? { metrics: values().map(([name, value]) => ({ name, value })) } : {},
    detach: async () => {},
  };
  return { context: () => ({ newCDPSession: async () => cdp }), evaluate: async () => longTasks.shift() } as never;
}

describe("CpuMeter", () => {
  it("reports the growth on the same page, and counts a new renderer and a new page from zero", async () => {
    const base = { TaskDuration: 1, ScriptDuration: 0.5, LayoutDuration: 0.1, JSHeapUsedSize: 2_097_152 };
    const after = { ...base, TaskDuration: 1.3, ScriptDuration: 0.7, LayoutDuration: 0.12, JSHeapUsedSize: 3_145_728 };
    // biome-ignore format: one mark a line
    const same = fakePage([base, after], [
      { origin: 100, now: 500, tasks: [[200, 80]] },
      { origin: 100, now: 900, tasks: [[200, 80], [600, 120], [700, 60]] },
    ]);
    expect(await (await CpuMeter.start(same, "chrome")).report()).toBe(
      "### CPU\n- the tab: script 200 ms, layout 20 ms, style 0 ms\n- long tasks: 2, longest 120 ms, 180 ms in all\n" +
        "- its renderer process, every tab in it: main thread busy 300 ms, JS heap +1.0 MB",
    );
    // biome-ignore format: one mark a line
    const moved = fakePage([{ TaskDuration: 5 }, { TaskDuration: 0.4, ScriptDuration: 0.1 }], [
      { origin: 100, now: 500, tasks: [] },
      { origin: 900, now: 50, tasks: [[10, 70]] },
    ]);
    const report = await (await CpuMeter.start(moved, "chrome")).report();
    expect(report).toContain("- the tab: script 100 ms, layout 0 ms, style 0 ms");
    expect(report).toContain("main thread busy 400 ms, JS heap +0.0 MB, a renderer the page moved to");
    expect(report).toContain("- long tasks: 1, longest 70 ms, 70 ms in all");
  });

  it("lets the call run and reports not measured when a dialog holds the page", async () => {
    vi.useFakeTimers();
    const cdp = { send: () => new Promise(() => {}), detach: vi.fn(async () => {}) };
    const page = { context: () => ({ newCDPSession: async () => cdp }) } as never;
    const meter = CpuMeter.start(page, "chrome");
    await vi.advanceTimersByTimeAsync(2000);
    const report = (await meter).report();
    expect(await report).toBe("### CPU\n- not measured: the page did not answer within 2 s (a dialog holds it)");
    expect(cdp.detach).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("says it needs Chrome on a browser without the DevTools Performance domain", async () => {
    await expect(CpuMeter.start({} as never, "camoufox")).rejects.toThrow(
      /^CPU metrics need Chrome \(its DevTools Performance domain\), and this browser runs on camoufox$/,
    );
    const refuse = () => Promise.reject(new Error("CDP session is only available in Chromium\nstack"));
    const page = { context: () => ({ newCDPSession: refuse }) } as never;
    await expect(CpuMeter.start(page, "upstream")).rejects.toThrow(
      /runs on upstream: CDP session is only available in Chromium$/,
    );
  });
});
