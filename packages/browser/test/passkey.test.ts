import type { Frame, Page } from "patchright-core";
import { describe, expect, it, vi } from "vitest";
import type { StepRun, StepSettle } from "../src/human-step.js";
import { passkeyResult, recordedLoginMethod } from "../src/login-passkey.js";
import { PasskeyWatch, createPasskeyProbe, parseReport, passkeyKind, passkeyOutcome } from "../src/passkey.js";

describe("passkeyKind", () => {
  it("is modal only for a WebAuthn request the person must answer now", () => {
    expect(passkeyKind({ publicKey: true })).toBe("modal");
    expect(passkeyKind({ publicKey: true, mediation: "optional" })).toBe("modal");
    expect(passkeyKind({ publicKey: true, mediation: "required" })).toBe("modal");
    expect(passkeyKind({ publicKey: true, mediation: "conditional" })).toBe("conditional");
    expect(passkeyKind({ publicKey: true, mediation: "silent" })).toBe("none");
    expect(passkeyKind({ publicKey: true, mediation: "bogus" })).toBe("none");
    expect(passkeyKind({ mediation: "required" })).toBe("none");
  });
});

describe("passkeyOutcome", () => {
  it("names how a ceremony settled, by its op and error name", () => {
    expect(passkeyOutcome("create", true)).toEqual({ kind: "created" });
    expect(passkeyOutcome("get", true)).toEqual({ kind: "used" });
    expect(passkeyOutcome("get", false, "NotAllowedError")).toEqual({ kind: "cancelled", error: "NotAllowedError" });
    expect(passkeyOutcome("get", false, "AbortError")).toEqual({ kind: "aborted", error: "AbortError" });
    expect(passkeyOutcome("create", false, "InvalidStateError")).toEqual({
      kind: "failed",
      error: "InvalidStateError",
    });
  });
});

describe("parseReport", () => {
  it("keeps only the fields a report has, and drops what is not one", () => {
    expect(parseReport({ id: "a1", op: "get", phase: "start", publicKey: true, challenge: "x" })).toEqual({
      id: "a1",
      op: "get",
      phase: "start",
      publicKey: true,
    });
    expect(parseReport({ id: "a1", op: "store", phase: "start" })).toBeUndefined();
    expect(parseReport("a1")).toBeUndefined();
  });
});

/** A page with a main frame, whose frame events a test emits. */
function fakePage(url = "https://example.com/login"): Page & { frame: Frame; emit(event: string, f: Frame): void } {
  const frame = {} as Frame;
  const on = new Map<string, Set<(f: Frame) => void>>();
  return {
    url: () => url,
    frame,
    on: (event: string, fn: (f: Frame) => void) => on.set(event, (on.get(event) ?? new Set()).add(fn)),
    off: (event: string, fn: (f: Frame) => void) => on.get(event)?.delete(fn),
    emit: (event: string, f: Frame) => {
      for (const fn of on.get(event) ?? []) fn(f);
    },
  } as unknown as Page & { frame: Frame; emit(event: string, f: Frame): void };
}

const run = (ended: StepRun["ended"]): StepRun => ({
  ended,
  waitedMs: 1200,
  lines: [],
  clicks: 0,
  fields: 0,
  liveInputs: 0,
  targetClicked: false,
});

describe("PasskeyWatch", () => {
  it("starts a step on a modal ceremony, ends it when the ceremony settles, and notes how it went once", async () => {
    const steps: StepSettle[] = [];
    const watch = new PasskeyWatch({
      unseen: () => undefined,
      paused: () => false,
      pending: async () => true,
      handoff: (_page, settle) => {
        steps.push(settle);
        return new Promise((resolve) => settle.onSettle(() => resolve(run("settled"))));
      },
    });
    const page = fakePage();
    watch.report({ id: "c1", op: "get", phase: "start", publicKey: true, mediation: "conditional" }, page, page.frame);
    expect(steps).toHaveLength(0);
    watch.report({ id: "m1", op: "create", phase: "start", publicKey: true }, page, page.frame);
    expect(steps).toHaveLength(1);
    expect(watch.running).toBeDefined();
    watch.report({ id: "m1", op: "create", phase: "settle", ok: true }, page, page.frame);
    await watch.running;
    const notes = watch.takeNotes();
    expect(notes.map((n) => n.data)).toEqual([
      { op: "create", origin: "https://example.com", ended: "settled", waitedMs: 1200, outcome: "created" },
    ]);
    expect(watch.takeNotes()).toEqual([]);
  });

  it("starts no step when the person cannot see Chrome's window, or already has the browser", () => {
    let handoffs = 0;
    const handoff = () => {
      handoffs++;
      return new Promise<StepRun>(() => {});
    };
    const pending = async () => true;
    const page0 = fakePage();
    const unseen = new PasskeyWatch({ unseen: () => "it has no window.", paused: () => false, pending, handoff });
    unseen.report({ id: "m1", op: "get", phase: "start", publicKey: true }, page0, page0.frame);
    expect(unseen.takeNotes().map((n) => n.data)).toEqual([{ op: "get", origin: "https://example.com", unseen: true }]);

    const held = new PasskeyWatch({ unseen: () => undefined, paused: () => true, pending, handoff });
    const page = fakePage();
    held.report({ id: "m2", op: "get", phase: "start", publicKey: true }, page, page.frame);
    expect(held.takeNotes()).toEqual([]);
    held.report({ id: "m2", op: "get", phase: "settle", ok: false, error: "NotAllowedError" }, page, page.frame);
    expect(held.takeNotes().map((n) => n.data)).toEqual([
      { op: "get", origin: "https://example.com", outcome: "cancelled", error: "NotAllowedError" },
    ]);
    expect(handoffs).toBe(0);
  });

  it("ends the step when the page navigates away from the request, not on a navigation within the document", async () => {
    let still = true;
    const watch = new PasskeyWatch({
      unseen: () => undefined,
      paused: () => false,
      pending: async () => still,
      handoff: (_page, settle) => new Promise((resolve) => settle.onSettle(() => resolve(run("settled")))),
    });
    const page = fakePage();
    watch.report({ id: "m1", op: "get", phase: "start", publicKey: true }, page, page.frame);
    page.emit("framenavigated", page.frame);
    await new Promise((r) => setTimeout(r, 0));
    expect(watch.running).toBeDefined();
    still = false;
    page.emit("framenavigated", page.frame);
    await watch.running;
    expect(watch.takeNotes().map((n) => n.data)).toEqual([
      { op: "get", origin: "https://example.com", ended: "settled", waitedMs: 1200, outcome: "left" },
    ]);
  });
});

describe("createPasskeyProbe with a frame that does not answer", () => {
  /**
   * A frame on a sign-in page. Every script it is asked to run answers `true` (the answer probe
   * ignores the value, and the sign-in check reads it as a sign-in page) once `answering` settles;
   * its probe state runs the wrapper's calls on fake methods, and `restore` waits for `restoring`.
   */
  function signInFrame(
    answering: Promise<unknown>,
    arming: Promise<unknown>,
    restoring: () => Promise<unknown>,
    held: () => Promise<unknown> | undefined = () => undefined,
  ) {
    const seen = { armed: 0, restored: 0 };
    const state = {
      next: () => new Promise(() => {}),
      arm: () => {},
      pending: new Set<string>(),
      restore: () => {
        seen.restored++;
        return restoring();
      },
    };
    const handle = {
      evaluate: async (fn: (s: typeof state, arg?: unknown) => unknown, arg?: unknown) => {
        await held();
        return await fn(state, arg);
      },
      dispose: () => Promise.resolve(),
    };
    const frame = {
      evaluate: async () => {
        await answering;
        return true;
      },
      evaluateHandle: async () => {
        await arming;
        seen.armed++;
        return handle;
      },
    };
    return { frame, seen };
  }

  const pageOf = (main: object, child: object) => {
    const page = {
      isClosed: () => false,
      once: () => page,
      mainFrame: () => main,
      frames: () => [main, child],
    };
    return page as unknown as Page;
  };
  const noSignIn = { evaluate: async () => false };
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((r) => {
      open = r;
    });
    return { opened, open };
  };

  it("does not wait for it, arms it once it answers, and puts the originals back when the action is over", async () => {
    const silent = gate();
    const { frame, seen } = signInFrame(silent.opened, silent.opened, async () => {});
    const page = pageOf(noSignIn, frame);
    const probe = createPasskeyProbe(() => {}, 50);
    const started = performance.now();
    const done = await probe.arm(page);
    expect(performance.now() - started).toBeLessThan(3_000);
    // A second action while the frame is still silent queues no second arming.
    const again = await probe.arm(page);
    expect(performance.now() - started).toBeLessThan(3_000);
    done();
    again();
    await new Promise((r) => setTimeout(r, 100));
    silent.open();
    await expect.poll(() => seen.restored).toBe(1);
    expect(seen.armed).toBe(1);
  });

  it("does not wait for a frame that answers and then goes silent before it is armed", async () => {
    const silent = gate();
    const { frame, seen } = signInFrame(Promise.resolve(), silent.opened, async () => {});
    const probe = createPasskeyProbe(() => {}, 50);
    const started = performance.now();
    const done = await probe.arm(pageOf(noSignIn, frame));
    expect(performance.now() - started).toBeLessThan(3_000);
    done();
    await new Promise((r) => setTimeout(r, 100));
    silent.open();
    await expect.poll(() => seen.restored).toBe(1);
    expect(seen.armed).toBe(1);
  });

  it("puts the originals back in the other frames while an armed frame went silent", async () => {
    const later = gate();
    // The child is armed first, then goes silent: its restore never answers.
    const child = signInFrame(Promise.resolve(), Promise.resolve(), () => new Promise(() => {}));
    const main = signInFrame(Promise.resolve(), later.opened, async () => {});
    const probe = createPasskeyProbe(() => {}, 50);
    const arming = probe.arm(pageOf(main.frame, child.frame));
    await expect.poll(() => child.seen.armed).toBe(1);
    later.open();
    const done = await arming;
    done();
    await expect.poll(() => main.seen.restored).toBe(1);
    expect(child.seen.restored).toBe(1);
  });

  it("waits for a main frame whose arming takes a few seconds, and the action runs", async () => {
    const later = gate();
    const main = signInFrame(Promise.resolve(), later.opened, async () => {});
    const probe = createPasskeyProbe(() => {}, 50);
    const arming = probe.arm(pageOf(main.frame, noSignIn), undefined, { ms: 1_000 });
    setTimeout(later.open, 100);
    const done = await arming;
    expect(main.seen.armed).toBe(1);
    done();
    await expect.poll(() => main.seen.restored).toBe(1);
  });

  /** What `arm` came to, read as the fake clock moves: "pending", "armed", or its error. */
  const outcomeOf = (arming: Promise<unknown>) => {
    const seen: { now: unknown } = { now: "pending" };
    void arming.then(
      () => {
        seen.now = "armed";
      },
      (error: unknown) => {
        seen.now = error;
      },
    );
    return seen;
  };
  const timeout = (step: string) => ({
    name: "PasskeyArmTimeout",
    message: `the passkey watch could not be set on the page within 10 s (${step})`,
  });
  const fake = async (run: () => Promise<void>) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  };

  it("refuses the action when the main frame's arming does not finish within 10 s, and puts the originals back once it does", () =>
    fake(async () => {
      // The main frame answers a script, then its arming stalls: the action must not wait the
      // call's whole limit, nor run unwatched.
      const late = gate();
      const main = signInFrame(Promise.resolve(), late.opened, async () => {});
      const probe = createPasskeyProbe(() => {}, 50);
      const outcome = outcomeOf(probe.arm(pageOf(main.frame, noSignIn)));
      await vi.advanceTimersByTimeAsync(9_999);
      expect(outcome.now).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome.now).toMatchObject(timeout("wrapping the page's passkey methods, in its main world"));
      // Armed late: no action holds the page, so its originals go back after the grace.
      late.open();
      await vi.advanceTimersByTimeAsync(50);
      expect(main.seen.armed).toBe(1);
      expect(main.seen.restored).toBe(1);
    }));

  it("puts back a child armed in time when the main frame's arming runs past its bound", () =>
    fake(async () => {
      const late = gate();
      const main = signInFrame(Promise.resolve(), late.opened, async () => {});
      const child = signInFrame(Promise.resolve(), Promise.resolve(), async () => {});
      const probe = createPasskeyProbe(() => {}, 50);
      const outcome = outcomeOf(probe.arm(pageOf(main.frame, child.frame)));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(outcome.now).toMatchObject(timeout("wrapping the page's passkey methods, in its main world"));
      expect(child.seen.armed).toBe(1);
      await vi.advanceTimersByTimeAsync(50);
      expect(child.seen.restored).toBe(1);
      late.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(main.seen.restored).toBe(1);
    }));

  it("keeps the frames of an action under way armed past another's timeout, and puts them back after both", () =>
    fake(async () => {
      // The main frame arms at once the first time; a second arming of it stalls until `free`.
      const free = gate();
      let holding = false;
      const main = signInFrame(
        Promise.resolve(),
        Promise.resolve(),
        async () => {},
        () => (holding ? free.opened : undefined),
      );
      const child = signInFrame(Promise.resolve(), Promise.resolve(), async () => {});
      const probe = createPasskeyProbe(() => {}, 50);
      const page = pageOf(main.frame, child.frame);
      const first = await probe.arm(page);
      holding = true;
      // A second call while the first is under way: its main frame stalls past the bound.
      const second = outcomeOf(probe.arm(page));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(second.now).toMatchObject(timeout("setting it again in the page's main world"));
      await vi.advanceTimersByTimeAsync(50);
      expect(child.seen.restored).toBe(0);
      // The first call ends; a third comes 30 ms into its grace and cancels the restore: the child
      // the first armed stays armed, and the third does not arm it again.
      first();
      await vi.advanceTimersByTimeAsync(30);
      const armedBefore = child.seen.armed;
      const third = outcomeOf(probe.arm(page));
      // Past the first call's grace: nothing goes back while the third waits.
      await vi.advanceTimersByTimeAsync(20);
      expect(child.seen.restored).toBe(0);
      expect(child.seen.armed).toBe(armedBefore);
      // The third times out at its bound: the frames go back once its own grace is over.
      await vi.advanceTimersByTimeAsync(9_980);
      expect(third.now).toMatchObject(timeout("setting it again in the page's main world"));
      expect(child.seen.restored).toBe(0);
      await vi.advanceTimersByTimeAsync(49);
      expect(child.seen.restored).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(child.seen.restored).toBe(1);
      expect(child.seen.armed).toBe(armedBefore);
      holding = false;
      free.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(main.seen.restored).toBeGreaterThanOrEqual(1);
    }));
});

describe("recordedLoginMethod", () => {
  it("keeps passkey for a passkey used, no method when the passkey path used none, and password otherwise", () => {
    expect(recordedLoginMethod(passkeyResult(["Signed in"], "used", false, false, undefined))).toBe("passkey");
    // The tab left the site: at replay, `auto` picks again rather than a password the site may not have.
    expect(recordedLoginMethod(passkeyResult(["Left"], "left", false, true, undefined))).toBeUndefined();
    expect(recordedLoginMethod({ content: [{ type: "text", text: "### Result\nFilled" }] })).toBe("password");
  });
});
