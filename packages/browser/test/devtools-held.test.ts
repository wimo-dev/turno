import { describe, expect, it } from "vitest";
import { devtoolsNow, refuseStepWhileRecording, refuseWhileHeld } from "../src/host.js";

/**
 * The devtools start tools while the vault guard holds a page or a person step holds the browser
 * (`refuseWhileHeld`), with stand-ins for the guard and the step.
 */

const STARTS = ["browser_start_tracing", "browser_start_video", "browser_start_recording"];
const STOPS = ["browser_stop_tracing", "browser_stop_video", "browser_stop_recording"];
const guard = (held: boolean) => ({ holdsAny: () => held });
const step = (open: boolean) => () => open;

describe("devtools starts while a page or the browser is held", () => {
  it.each(STARTS)("refuses %s while the vault guard holds a page", (name) => {
    expect(refuseWhileHeld(name, guard(true), step(false))).toMatch(
      new RegExp(
        `^${name} cannot start while a page holds values browser_login filled .*: start .* before browser_login, or once that page has moved on to another document$`,
      ),
    );
  });

  it.each(STARTS)("refuses %s while a person step is open", (name) => {
    expect(refuseWhileHeld(name, guard(false), step(true))).toMatch(
      new RegExp(
        `^${name} cannot start while a person step \\(browser_request_human\\) is open: start .* once it has ended$`,
      ),
    );
  });

  it.each(STARTS)("allows %s when nothing is held", (name) => {
    expect(refuseWhileHeld(name, guard(false), step(false))).toBeUndefined();
  });

  it.each([...STOPS, "browser_click", "browser_snapshot", "browser_video_chapter"])("never refuses %s", (name) => {
    for (const held of [true, false])
      for (const open of [true, false]) expect(refuseWhileHeld(name, guard(held), step(open))).toBeUndefined();
  });

  it("counts a start that passed its checks as a recording, for browser_login and browser_request_human", () => {
    const running = { devtools: new Map<string, Set<string>>(), devtoolsStarting: new Map<string, number>() };
    expect(devtoolsNow(running)).toBeUndefined();
    running.devtoolsStarting.set("a trace", 1);
    expect(devtoolsNow(running)).toBe("a trace");
    running.devtoolsStarting.clear();
    running.devtools.set("a video", new Set(["session"]));
    expect(devtoolsNow(running)).toBe("a video");
  });

  it.each([
    ["a trace", "browser_stop_tracing"],
    ["a video", "browser_stop_video"],
    ["an action recording", "browser_stop_recording"],
  ])("refuses a person step while the agent records %s, naming %s", (what, stop) => {
    expect(refuseStepWhileRecording(what)).toBe(
      `browser_request_human starts no step while you record ${what} with the devtools capability: stop it first (${stop})`,
    );
  });

  it("opens a person step when nothing records", () => {
    expect(refuseStepWhileRecording(undefined)).toBeUndefined();
  });
});
