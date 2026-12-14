import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_SCRIPT_TIMEOUT_MS,
  callTimeoutMs,
  scriptTimeoutMs,
  stuckMessage,
  watchCall,
} from "../src/call-watchdog.js";
import { PaceGate } from "../src/pace-gate.js";

describe("call watchdog", () => {
  it("reads the limit from TURNO_BROWSER_CALL_TIMEOUT and refuses what is not a duration", () => {
    expect(callTimeoutMs({})).toBe(DEFAULT_CALL_TIMEOUT_MS);
    expect(callTimeoutMs({ TURNO_BROWSER_CALL_TIMEOUT: "2m" })).toBe(120_000);
    expect(callTimeoutMs({ TURNO_BROWSER_CALL_TIMEOUT: "0" })).toBe(0);
    expect(scriptTimeoutMs({})).toBe(DEFAULT_SCRIPT_TIMEOUT_MS);
    expect(scriptTimeoutMs({ TURNO_BROWSER_SCRIPT_TIMEOUT: "30m" })).toBe(1_800_000);
    expect(() => callTimeoutMs({ TURNO_BROWSER_CALL_TIMEOUT: "soon" })).toThrow(
      /TURNO_BROWSER_CALL_TIMEOUT must be a duration like "90s", "2m" or "0" \(no limit\), not "soon"/,
    );
  });

  it("answers with the call's value, or with what was stuck once the limit passed", async () => {
    expect(
      await watchCall(
        Promise.resolve("done"),
        1_000,
        () => false,
        () => "stuck",
      ),
    ).toBe("done");
    const never = new Promise<string>(() => {});
    expect(
      await watchCall(
        never,
        20,
        () => false,
        () => "stuck",
      ),
    ).toBe("stuck");
    // No limit: the call's own value, however long it takes.
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve("slow"), 50));
    expect(
      await watchCall(
        slow,
        0,
        () => false,
        () => "stuck",
      ),
    ).toBe("slow");
  });

  it("does not count the time the person has the browser", async () => {
    let held = true;
    setTimeout(() => {
      held = false;
    }, 50);
    const t0 = performance.now();
    expect(
      await watchCall(
        new Promise<string>(() => {}),
        30,
        () => held,
        () => "stuck",
      ),
    ).toBe("stuck");
    expect(performance.now() - t0).toBeGreaterThanOrEqual(55);
    // Held all along: a call the person's time made long still answers with its own value.
    held = true;
    const later = new Promise<string>((resolve) => setTimeout(() => resolve("done"), 120));
    expect(
      await watchCall(
        later,
        30,
        () => held,
        () => "stuck",
      ),
    ).toBe("done");
  });

  it("adds the time the call's own pace holds ran to the limit, to the millisecond", async () => {
    vi.useFakeTimers();
    try {
      // A 100 ms limit, a gate whose hold runs from `from` until released at `to` (or its slot and grace).
      const answered = async (from: number, to: number | undefined, until = 60_000) => {
        const t0 = Date.now();
        const gate = new PaceGate({}, "unused");
        let release = () => {};
        const hold = () => void (release = gate.hold({ session: "s", agent: true, until: t0 + until }));
        vi.setSystemTime(t0 + Math.min(from, 0));
        if (from <= 0) hold();
        vi.setSystemTime(t0);
        const done = watchCall(
          new Promise(() => {}),
          100,
          () => false,
          () => "stuck",
          undefined,
          { gate, session: "s" },
        );
        if (from > 0) setTimeout(hold, from);
        if (to !== undefined) setTimeout(() => release(), to);
        const at = done.then(() => Date.now() - t0);
        await vi.advanceTimersByTimeAsync(5_000);
        return await at;
      };
      expect(await answered(0, 650)).toBe(750);
      expect(await answered(-50, 30)).toBe(130);
      // Never released: it ends at its slot (200 ms) and a second of grace.
      expect(await answered(50, undefined, 200)).toBe(1_250);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a call a second after a dialog opened, while the dialog still shows", async () => {
    let open = false;
    const listeners = new Set<() => void>();
    const dialogs = {
      open: () => open,
      on: (l: () => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      graceMs: 40,
    };
    const opens = (ms: number) =>
      setTimeout(() => {
        open = true;
        for (const l of listeners) l();
      }, ms);
    // No limit (a script): only the dialog cuts it short.
    opens(20);
    const t0 = performance.now();
    expect(
      await watchCall(
        new Promise<string>(() => {}),
        0,
        () => false,
        (why) => why,
        dialogs,
      ),
    ).toBe("dialog");
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(listeners.size).toBe(0);

    // A call that finishes within the grace period keeps its value.
    open = false;
    opens(10);
    const quick = new Promise<string>((resolve) => setTimeout(() => resolve("done"), 30));
    expect(
      await watchCall(
        quick,
        0,
        () => false,
        (why) => why,
        dialogs,
      ),
    ).toBe("done");

    // A dialog already showing when the call starts counts; one answered meanwhile does not.
    open = true;
    expect(
      await watchCall(
        new Promise<string>(() => {}),
        0,
        () => false,
        (why) => why,
        dialogs,
      ),
    ).toBe("dialog");
    open = true;
    setTimeout(() => {
      open = false;
    }, 10);
    const after = new Promise<string>((resolve) => setTimeout(() => resolve("done"), 120));
    expect(
      await watchCall(
        after,
        0,
        () => false,
        (why) => why,
        dialogs,
      ),
    ).toBe("done");
  });

  it("asks, once the grace ran out, whether the dialog still holds a call that may have moved", async () => {
    const dialogs = (holds: boolean) => ({
      open: () => true,
      on: () => () => {},
      graceMs: 20,
      stillHolds: async () => holds,
    });
    // The call left the tab with the dialog (a new tab): only the limit ends it.
    const t0 = performance.now();
    expect(
      await watchCall(
        new Promise<string>(() => {}),
        200,
        () => false,
        (why) => why,
        dialogs(false),
      ),
    ).toBe("limit");
    expect(performance.now() - t0).toBeGreaterThanOrEqual(190);
    // It is still on that tab: the dialog answers it.
    expect(
      await watchCall(
        new Promise<string>(() => {}),
        5_000,
        () => false,
        (why) => why,
        dialogs(true),
      ),
    ).toBe("dialog");
  });

  it("says when a dialog, not the limit, cut a call short", () => {
    expect(
      stuckMessage({
        tool: "browser_tabs",
        limitMs: 90_000,
        pending: "browser_tabs itself",
        url: "https://example.test/home",
        dialogs: [{ type: "alert", message: "Session about to end" }],
        reason: "dialog",
      }),
    ).toContain(
      "browser_tabs did not finish once the page on https://example.test/home opened a dialog, so this server answers it now",
    );
  });

  it("says what was pending, where, and the dialog that holds the page", () => {
    const text = stuckMessage({
      tool: "browser_click",
      limitMs: 90_000,
      pending: "the checks turno runs on the page after the call",
      url: "https://example.test/sign-in",
      dialogs: [{ type: "alert", message: "Wrong profile" }],
    });
    expect(text).toContain(
      "browser_click did not finish within 90 s on https://example.test/sign-in, so this server answers it now and keeps serving",
    );
    expect(text).toContain("Still pending: the checks turno runs on the page after the call.");
    expect(text).toContain('the page shows an "alert" dialog with message "Wrong profile"');
    expect(text).toContain("browser_handle_dialog");
  });
});
