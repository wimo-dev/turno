import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_SCRIPT_TIMEOUT_MS,
  type DialogWatch,
  HELD_CALL_ANSWER_BY_MS,
  OPENING_UNCOUNTED_MS,
  ScriptLimit,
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

  it("adds the time the call's own pace holds ran to the limit of the phase they ran in, once", async () => {
    vi.useFakeTimers();
    try {
      // A hold from `from` to `to`; the limit (call 100 ms, script 300 ms) changes at `started` and `returned`.
      const answered = async (from: number, to: number, started?: number, returned?: number) => {
        const [t0, gate, limit] = [Date.now(), new PaceGate({}, "unused"), new ScriptLimit(100, 300)];
        let release = () => {};
        const hold = () => void (release = gate.hold({ session: "s", agent: true, until: t0 + 60_000 }));
        vi.setSystemTime(t0 + Math.min(from, 0));
        if (from <= 0) hold();
        vi.setSystemTime(t0);
        const [pace, never, phase] = [{ gate, session: "s" }, () => false, () => limit.phase];
        const done = watchCall(new Promise(() => {}), limit, never, phase, undefined, pace);
        if (from > 0) setTimeout(hold, from);
        setTimeout(() => release(), to);
        if (started !== undefined) setTimeout(() => limit.scriptStarted(), started);
        if (returned !== undefined) setTimeout(() => limit.scriptReturned(), returned);
        const at = done.then((where) => [where, Date.now() - t0]);
        await vi.advanceTimersByTimeAsync(5_000);
        return await at;
      };
      // One limit at most over the whole call: a hold longer than the limit adds the limit.
      expect(await answered(0, 650)).toEqual(["before", 200]);
      expect(await answered(-50, 30)).toEqual(["before", 130]); // Only its part after the call began.
      expect(await answered(10, 60)).toEqual(["before", 150]); // A hold shorter than the limit adds its own length.
      // That one limit is the smallest the call counted under (the call's 100 ms, not the script's 300 ms).
      expect(await answered(100, 300, 50)).toEqual(["script", 450]);
      // Across the script's start, its part after the start extends the script's limit, by what the
      // part before it left of that one limit (100 - 60 ms).
      expect(await answered(20, 150, 80)).toEqual(["script", 420]);
      // Held while the script ran, which then returned: the call's limit counts from the return, without it.
      expect(await answered(60, 160, 50, 200)).toEqual(["after", 300]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("extends the limit by one limit at most over back-to-back holds, and looks again once a second while one runs", async () => {
    vi.useFakeTimers();
    try {
      const t0 = Date.now();
      const gate = new PaceGate({}, "unused");
      const looks = vi.spyOn(gate, "heldMs");
      const pace = { gate, session: "s" };
      const never = () => false;
      // 51 holds of 100 ms, one after another, on a 100 ms limit: answered at limit + one limit.
      let at = 0;
      void watchCall(new Promise(() => {}), 100, never, () => "limit", undefined, pace).then(() => {
        at = Date.now() - t0;
      });
      for (let i = 0; i < 51; i++) {
        const release = gate.hold({ session: "s", agent: true, until: Date.now() + 60_000 });
        await vi.advanceTimersByTimeAsync(100);
        release();
      }
      expect(at).toBe(200);
      // A 20 s hold from just before a 30 s limit: looked at once a second, then answered at its end.
      const t1 = Date.now();
      looks.mockClear();
      let end = 0;
      void watchCall(new Promise(() => {}), 30_000, never, () => "limit", undefined, { gate, session: "t" }).then(
        () => {
          end = Date.now() - t1;
        },
      );
      await vi.advanceTimersByTimeAsync(29_999);
      const release = gate.hold({ session: "t", agent: true, until: Date.now() + 60_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      release();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(end).toBe(50_000);
      expect(looks.mock.calls.length).toBeLessThanOrEqual(22);
    } finally {
      vi.useRealTimers();
    }
  });

  it("charges the person's pause nothing, refills nothing with it, and answers a call by its cap", async () => {
    vi.useFakeTimers();
    try {
      // `holds` and the person's `pauses` as [from, to) in ms; `events` run at their time; `work` ends then.
      // `ends`: the pause gate tells when the last pause ended (a person step does not).
      const run = async (
        limit: number | ScriptLimit,
        holds: Array<[number, number]>,
        pauses: Array<[number, number]> = [],
        events: Array<[number, () => void]> = [],
        work?: number,
        ends = true,
      ) => {
        const [t0, gate] = [Date.now(), new PaceGate({}, "unused")];
        const now = () => Date.now() - t0;
        for (const [from, to] of holds)
          setTimeout(() => {
            const release = gate.hold({ session: "s", agent: true, until: Date.now() + 3_600_000 });
            setTimeout(release, to - from);
          }, from);
        for (const [at, event] of events) setTimeout(event, at);
        const held = () => pauses.some(([from, to]) => now() >= from && now() < to);
        const value = new Promise<string>((resolve) => work !== undefined && setTimeout(() => resolve("done"), work));
        const dialogs: DialogWatch = { open: () => false, on: () => () => {} };
        const stuck = () => (typeof limit === "number" ? "limit" : limit.phase);
        const ended = () => {
          const past = pauses.filter(([, to]) => to <= now()).map(([, to]) => t0 + to);
          return ends && past.length ? Math.max(...past) : undefined;
        };
        const at = watchCall(value, limit, held, stuck, dialogs, { gate, session: "s" }, ended).then((why) => [
          why,
          now(),
        ]);
        await vi.advanceTimersByTimeAsync(400_000);
        return await at;
      };
      // The limit counts again from the pause's end (seen at the next look), with a hold running across it...
      expect(await run(100, [[0, 5_000]], [[0, 1_000]])).toEqual(["limit", 1_200]);
      // A pause between two looks counts too, from its end: 90 s after a pause from 30 to 80 s...
      expect(await run(90_000, [], [[30_000, 80_000]])).toEqual(["limit", 170_000]);
      expect(await run(5_000, [], [[1_000, 4_000]])).toEqual(["limit", 9_000]);
      // ...and so does each of several short ones, the last one last.
      const short: Array<[number, number]> = [
        [1_000, 1_500],
        [3_000, 3_500],
        [6_000, 6_200],
      ];
      expect(await run(5_000, [], short)).toEqual(["limit", 11_200]);
      // A pause with no end time counts from the first look after it, once a second in the pause.
      expect(await run(5_000, [], [[0, 2_100]], [], undefined, false)).toEqual(["limit", 8_000]);
      // A hold while the person has the browser extends nothing and draws nothing: a hold after it still does.
      expect(
        await run(
          100,
          [
            [50, 300],
            [530, 590],
          ],
          [[0, 500]],
        ),
      ).toEqual(["limit", 660]);
      expect(
        await run(
          100,
          [
            [0, 95],
            [530, 555],
          ],
          [[0, 500]],
        ),
      ).toEqual(["limit", 625]);
      // A hold before the pause drew 90 of the 100 ms: after it, a 25 ms hold adds only the 10 ms left.
      expect(
        await run(
          100,
          [
            [0, 90],
            [410, 435],
          ],
          [[150, 390]],
        ),
      ).toEqual(["limit", 500]);
      // Nor does a change of phase in the pause draw on what the pause held.
      const paused = new ScriptLimit(100, 300);
      const start = (limit: ScriptLimit, at: number): [number, () => void] => [at, () => limit.scriptStarted()];
      expect(
        await run(
          paused,
          [
            [120, 180],
            [520, 580],
          ],
          [[50, 490]],
          [start(paused, 190)],
        ),
      ).toEqual(["script", 850]);
      // A script limit below the call's: the extension in the script is that smaller one (100 ms)...
      const script = new ScriptLimit(300, 100);
      expect(await run(script, [[20, 1_000]], [], [start(script, 10)])).toEqual(["script", 210]);
      // ...and what the call drew past it before the script leaves none, even through the person's pause.
      const drawn = new ScriptLimit(300, 100);
      expect(await run(drawn, [[0, 250]], [[260, 750]], [start(drawn, 350)])).toEqual(["script", 850]);
      // With the defaults, a call held all along answers by the cap, not at twice its limit.
      expect(await run(DEFAULT_CALL_TIMEOUT_MS, [[0, 300_000]])).toEqual(["limit", HELD_CALL_ANSWER_BY_MS]);
      // A limit set past the cap gets no extension, through a pause too...
      expect(await run(120_000, [[0, 300_000]])).toEqual(["limit", 120_000]);
      expect(await run(120_000, [[0, 300_000]], [[0, 130_000]])).toEqual(["limit", 250_000]);
      // ...and no limit stays none, however long the call is held.
      expect(await run(0, [[0, 300_000]], [], [], 350_000)).toEqual(["done", 350_000]);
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

  it("names the phase a call was in when no part of it is named", () => {
    const stuck = { tool: "browser_click", limitMs: 90_000, pending: "browser_click itself", dialogs: [] };
    expect(stuckMessage({ ...stuck, step: "observe" })).toContain(
      "Still pending: browser_click itself (in the reads of the page after the call).",
    );
    expect(stuckMessage({ ...stuck, step: "paceHold" })).toContain(
      "Still pending: browser_click itself (in the pace's hold for its slot).",
    );
    expect(stuckMessage(stuck)).toContain("Still pending: browser_click itself. What it did");
  });

  it("names the phase a call was in when a dialog, not the limit, answers it", () => {
    const text = stuckMessage({
      tool: "browser_click",
      limitMs: 90_000,
      pending: "browser_click itself",
      step: "settle",
      url: "https://example.test/home",
      dialogs: [{ type: "alert", message: "Wait" }],
      reason: "dialog",
    });
    expect(text).toContain(
      "browser_click did not finish once the page on https://example.test/home opened a dialog, so this server answers it now",
    );
    expect(text).toContain(
      "Still pending: browser_click itself (in the wait after the action for the page to be done with it).",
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

  it("refuses an action when the deadline passed before the timer could run", async () => {
    vi.useFakeTimers();
    try {
      let expired: (() => boolean) | undefined;
      const answer = watchCall(
        new Promise<string>(() => {}),
        2000,
        () => false,
        () => "limit",
        undefined,
        undefined,
        undefined,
        undefined,
        (check) => {
          expired = check;
        },
      );
      expect(expired?.()).toBe(false);
      vi.setSystemTime(Date.now() + 2100);
      expect(expired?.()).toBe(true);
      expect(await answer).toBe("limit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not count the call's opening, up to 30 s, within the extension the holds share", async () => {
    vi.useFakeTimers();
    try {
      // `limit` ms; the call has its page at `pageAt` (undefined: never); `pause` [from, to) the
      // person has the browser; `hold` [from, to) a pace hold of the call. When is it answered?
      const answeredAt = async (
        limit: number,
        pageAt: number | undefined,
        { pause, hold }: { pause?: [number, number]; hold?: [number, number] } = {},
      ) => {
        const t0 = Date.now();
        const gate = new PaceGate({}, "unused");
        const opening = (since: number, now: number) => {
          const from = Math.max(t0, since);
          const to = Math.min(pageAt === undefined ? now : t0 + pageAt, now);
          return { from, to, ms: Math.max(0, to - from), done: pageAt !== undefined && now >= t0 + pageAt };
        };
        const at = (ms: number) => t0 + ms;
        const held = () => pause !== undefined && Date.now() >= at(pause[0]) && Date.now() < at(pause[1]);
        const ended = () => (pause && Date.now() >= at(pause[1]) ? at(pause[1]) : undefined);
        let answered: number | undefined;
        const pace = { gate, session: "s" };
        void watchCall(new Promise(() => {}), limit, held, () => "limit", undefined, pace, ended, opening).then(() => {
          answered = Date.now() - t0;
        });
        let release: (() => void) | undefined;
        for (let ms = 0; ms < 200_000 && answered === undefined; ms += 100) {
          if (hold && ms === hold[0]) release = gate.hold({ session: "s", agent: true, until: Date.now() + 60_000 });
          if (hold && ms === hold[1]) release?.();
          await vi.advanceTimersByTimeAsync(100);
        }
        return answered;
      };
      expect(OPENING_UNCOUNTED_MS).toBe(30_000);
      // A 2 s limit: counted from min(pageAt, start + 30 s).
      expect(await answeredAt(2_000, 2_500)).toBe(4_500);
      expect(await answeredAt(2_000, undefined)).toBe(32_000);
      expect(await answeredAt(2_000, 40_000)).toBe(32_000);
      expect(await answeredAt(2_000, 1_000)).toBe(3_000);
      // A pace hold inside the opening counts once.
      expect(await answeredAt(2_000, 3_000, { hold: [1_000, 2_500] })).toBe(5_000);
      // A 90 s limit: a start that never ends is answered by the cap.
      expect(await answeredAt(90_000, undefined)).toBe(HELD_CALL_ANSWER_BY_MS);
      // A pause before the page: counted from the page, after the pause.
      expect(await answeredAt(90_000, 60_000, { pause: [5_000, 50_000] })).toBe(150_000);
      // A pause after the page: counted again from the pause's end.
      expect(await answeredAt(90_000, 10_000, { pause: [40_000, 70_000] })).toBe(160_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts again from the end of a person step an action check saw, not from the next look", async () => {
    vi.useFakeTimers();
    try {
      const t0 = Date.now();
      // A person step holds the browser from 10 s to 20 s and has no end time.
      const held = () => Date.now() >= t0 + 10_000 && Date.now() < t0 + 20_000;
      let expired: (() => boolean) | undefined;
      let answered: number | undefined;
      void watchCall(
        new Promise(() => {}),
        90_000,
        held,
        () => "limit",
        undefined,
        undefined,
        () => undefined,
        undefined,
        (check) => {
          expired = check;
        },
      ).then(() => {
        answered = Date.now() - t0;
      });
      for (let ms = 0; ms < 200_000 && answered === undefined; ms += 100) {
        // The call's action check comes while the step holds the browser.
        if (ms === 15_000) expect(expired?.()).toBe(false);
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(answered).toBe(110_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
