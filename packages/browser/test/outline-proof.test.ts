import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { plannerReason } from "../src/native-core.js";

/**
 * Throwaway: the fails-on-main half of #1257, on main's tree. A Linux lane without the addon gets
 * main's sentence, which says the platform has none to load; that is false for Linux, which has a
 * package, and #1257 is what fixes it. The case reads the sentence the product builds, from the
 * source, so it fails with main's words and passes with the branch's.
 */
it("main's sentence names the install or build step, not none to load", () => {
  // The reason a Linux lane without the addon gets, the way `load` gives it, and the sentence
  // `whyNot` and the slide build from it today: main asks for the build; the branch asks per case.
  const reason = plannerReason();
  const source = readFileSync(join(import.meta.dirname, "..", "src", "captcha.ts"), "utf8");
  const namesStep = /install turno-browser-native-|pnpm native:build/.test(source);
  expect(namesStep, `reason=${reason}; main's slide sentence is in geetest.ts and asks for the build`).toBe(true);
  expect(source).not.toContain("none to load");
});
