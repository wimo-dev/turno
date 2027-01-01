import { describe, expect, it } from "vitest";
import { refuseWhileHeld } from "../src/host.js";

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
        `^${name} cannot start while a person step \\(browser_request_human\\) is open: start .* before the step, or once it has ended$`,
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
});
