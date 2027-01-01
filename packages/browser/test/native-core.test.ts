import { afterEach, describe, expect, it, vi } from "vitest";
import { snappedDrag } from "../src/captcha-core/plan.js";
import { Rng, personaFor, planMove } from "../src/humanize.js";
import { drag, hold, loadPlanners, move, plannerReason, plannerSource, resetPlanners } from "../src/native-core.js";

/**
 * The facade picks the addon or the twins, never invents input, and falls back for the rest of
 * the process when the addon fails. These tests force one path or the other, so they do not
 * depend on whether a build exists on the machine running them.
 */

afterEach(() => {
  vi.unstubAllEnvs();
  resetPlanners();
});

const opts = (seed: number) => ({ seed, persona: personaFor(5), level: "full" as const });

describe("the captcha planners facade", () => {
  it("draws the twin's plan with TURNO_BROWSER_NATIVE=off", () => {
    vi.stubEnv("TURNO_BROWSER_NATIVE", "off");
    resetPlanners();
    expect(plannerSource()).toBe("TS");
    expect(plannerReason()).toBe("TURNO_BROWSER_NATIVE=off");
    const { rows, seed } = drag({ x: 0, y: 0 }, { x: 200, y: 0 }, { overshoot: 3 }, opts(11));
    const rng = new Rng(11);
    expect(rows).toEqual(snappedDrag({ x: 0, y: 0 }, { x: 200, y: 0 }, { overshoot: 3 }, "full", rng, personaFor(5)));
    expect(seed).not.toBe(11);
  });

  it("passes the next state on so two calls stay on one sequence", () => {
    vi.stubEnv("TURNO_BROWSER_NATIVE", "off");
    resetPlanners();
    const first = move({ x: 0, y: 0 }, { x: 100, y: 0 }, 20, opts(5));
    const second = move({ x: 100, y: 0 }, { x: 140, y: 90 }, 20, { ...opts(first.seed) });
    const rng = new Rng(first.seed);
    const rows = planMove({ x: 100, y: 0 }, { x: 140, y: 90 }, 20, "full", rng, personaFor(5));

    expect(second.rows).toEqual(rows.map((s): [number, number, number, number] => [s.x, s.y, s.wait, 0]));
  });

  it("falls back to the twins for good when a planner fails, logging once", () => {
    // A stand-in addon whose planner throws, the way the addon reports a Rust panic.
    let calls = 0;
    const failing = {
      planMove: () => {
        calls++;
        throw new Error("NATIVE_PANIC");
      },
      planDrag: () => {
        throw new Error("NATIVE_PANIC");
      },
    };
    const read = vi.fn(() => failing);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    loadPlanners({ file: "/nonexistent/turno-native.node", require: read });
    expect(plannerSource()).toBe("native");
    const first = move({ x: 0, y: 0 }, { x: 100, y: 0 }, 20, opts(4));
    expect(first.rows.length).toBeGreaterThan(0);
    expect(plannerSource()).toBe("TS");
    expect(plannerReason()).toBe("NATIVE_PANIC");
    const second = move({ x: 0, y: 0 }, { x: 100, y: 0 }, 20, opts(4));
    expect(second.rows).toEqual(first.rows);
    expect(calls).toBe(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]).toEqual(["turno-browser: native planners unavailable (NATIVE_PANIC), using TS"]);
  });

  it("holds inside the box and returns the button up", () => {
    vi.stubEnv("TURNO_BROWSER_NATIVE", "off");
    resetPlanners();
    const { rows } = hold({ x: 10, y: 10, width: 40, height: 24 }, 400, 3, personaFor(3));
    const last = rows[rows.length - 1]!;
    expect(last[3]).toBe(0);
    expect(rows.some((r) => r[3] === 1)).toBe(true);
  });
});

describe("the doctor row for the planners", () => {
  it("says native, or TS with its reason", async () => {
    const { plannerCheck } = await import("../src/doctor.js");
    expect(
      plannerCheck(
        () => "native",
        () => undefined,
      ),
    ).toEqual({
      area: "system",
      level: "ok",
      text: "captcha planners: native (turno-native addon)",
    });
    expect(
      plannerCheck(
        () => "TS",
        () => "no native build for this platform",
      ),
    ).toEqual({
      area: "system",
      level: "info",
      text: "captcha planners: TS (no native build for this platform)",
    });
  });
});
