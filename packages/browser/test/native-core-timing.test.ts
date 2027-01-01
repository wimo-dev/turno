import { afterEach, describe, expect, it, vi } from "vitest";
import { Rng, clickTiming, keyDelays, personaFor } from "../src/humanize.js";
import { clickPauses, typingDelays, resetPlanners } from "../src/native-core.js";

/**
 * The timing facade: the same pauses with the addon off, and the addon's own answer when it is
 * on (the oracle covers the agreement itself in `native-timing.test.ts`).
 */

afterEach(() => {
  vi.unstubAllEnvs();
  resetPlanners();
});

describe("the timing facade", () => {
  it("draws the twin's pauses with TURNO_BROWSER_NATIVE=off", () => {
    vi.stubEnv("TURNO_BROWSER_NATIVE", "off");
    resetPlanners();
    expect(clickPauses(7, "full")).toEqual(clickTiming("full", new Rng(7)));
    const twin = keyDelays("hi there", "full", new Rng(7), personaFor(7));
    const got = typingDelays(7, "hi there", "full", personaFor(7));
    expect(got.length).toBe(twin.length);
    got.forEach((w, i) => expect(Math.abs(w - twin[i]!)).toBeLessThan(1e-9 * Math.max(1, Math.abs(w))));
  });
});
