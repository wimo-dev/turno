import { describe, expect, it } from "vitest";
import { CallClock, currentClock, resultTokens, timed, withClock, withLastText } from "../src/timing.js";

/** A clock that reads a time the test moves by hand. */
function manual() {
  const time = { now: 0 };
  return { time, clock: new CallClock(() => time.now) };
}

describe("CallClock", () => {
  it("adds up the spans of a phase, and leaves a span's nested spans out of it", () => {
    const { time, clock } = manual();
    const guard = clock.start("guard");
    time.now = 4;
    guard();
    // The settle happens inside the action, so the action is what is left of it.
    const action = clock.start("action");
    time.now = 10;
    const settle = clock.start("settle");
    time.now = 30;
    settle();
    time.now = 35;
    action();
    const again = clock.start("guard");
    time.now = 36;
    again();
    clock.add("observe", 7);
    expect(clock.snapshot()).toEqual({ guard: 5, action: 11, settle: 20, observe: 7 });
  });

  it("says which phase the call is in now: the innermost open span, none once all ended", () => {
    const { clock } = manual();
    expect(clock.phase).toBeUndefined();
    const action = clock.start("action");
    const settle = clock.start("settle");
    expect(clock.phase).toBe("settle");
    settle();
    expect(clock.phase).toBe("action");
    action();
    expect(clock.phase).toBeUndefined();
  });

  it("rounds each phase to 0.1 ms and leaves out the phases that never ran", () => {
    const { clock } = manual();
    clock.add("guard", 1.26);
    clock.add("action", 2.34);
    clock.add("resultTokens", 310);
    expect(clock.snapshot()).toEqual({ guard: 1.3, action: 2.3, resultTokens: 310 });
  });

  it("counts a part added after the call (the CPU or dialog section) in the result's tokens", () => {
    const result = {
      content: [{ type: "text", text: "x".repeat(400) }],
      _meta: { timing: { action: 2, resultTokens: 100 } },
    };
    const out = withLastText(result, "y".repeat(40));
    expect(out.content.map((p) => p.text)).toEqual(["x".repeat(400), "y".repeat(40)]);
    expect(out._meta.timing).toEqual({ action: 2, resultTokens: 110 });
    expect(resultTokens(out)).toBe(110);
    // Without a timing, the part is only added.
    expect(withLastText({ content: [] }, "z")).toEqual({ content: [{ type: "text", text: "z" }] });
  });

  it("keeps the phases of two calls that run at once apart, whatever code adds to them", async () => {
    const one = manual();
    const two = manual();
    expect(currentClock()).toBeUndefined();
    let guarded!: () => void;
    const guard = new Promise<void>((resolve) => {
      guarded = resolve;
    });
    // Deep code reaches its call's clock without being handed it, after the other call ran.
    const settle = async (time: { now: number }, ms: number) => {
      const end = currentClock()!.start("settle");
      time.now += ms;
      end();
    };
    const first = withClock(one.clock, async () => {
      const end = currentClock()!.start("action");
      await guard;
      await settle(one.time, 3);
      one.time.now += 2;
      end();
    });
    const second = withClock(two.clock, async () => {
      await timed("guard", async () => {
        two.time.now += 8;
      });
      guarded();
      await timed("action", async () => {
        two.time.now += 1;
      });
    });
    await Promise.all([first, second]);
    expect(one.clock.snapshot()).toEqual({ action: 2, settle: 3 });
    expect(two.clock.snapshot()).toEqual({ guard: 8, action: 1 });
  });
});
