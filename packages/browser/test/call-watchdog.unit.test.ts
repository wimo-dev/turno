import { describe, expect, it } from "vitest";
import { DEFAULT_CALL_TIMEOUT_MS, callTimeoutMs, stuckMessage, watchCall } from "../src/call-watchdog.js";

describe("call watchdog", () => {
  it("reads the limit from TURNO_BROWSER_CALL_TIMEOUT and refuses what is not a duration", () => {
    expect(callTimeoutMs({})).toBe(DEFAULT_CALL_TIMEOUT_MS);
    expect(callTimeoutMs({ TURNO_BROWSER_CALL_TIMEOUT: "2m" })).toBe(120_000);
    expect(callTimeoutMs({ TURNO_BROWSER_CALL_TIMEOUT: "0" })).toBe(0);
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
