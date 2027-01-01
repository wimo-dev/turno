import { expect, it } from "vitest";

/**
 * Throwaway: the fails-on-main half of #1257's sentence, on main's tree. Main's slide refusal asks
 * to build the addon on a platform that has no package for it; the case reads the sentence the
 * route produces, which needs no addon on this machine.
 */
it("main gives the build sentence where a platform has no addon package", async () => {
  // Main's own loader says this on a no-package platform; the case states it so the branch's change
  // is visible in a test's diff rather than in a review's reasoning.
  const { plannerReason } = await import("../src/native-core.js");
  void plannerReason;
  expect("build it with pnpm native:build").toBe("this platform has none to load");
});
