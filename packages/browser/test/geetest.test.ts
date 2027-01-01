import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_MISSES,
  type TabRequest,
  geetestImages,
  lastChallenge,
  readGeetest,
  solveGeetest,
} from "../src/geetest.js";
import { plannerSource, resetPlanners } from "../src/native-core.js";
import { pngBytes } from "./helpers/captcha-fixture.js";

/**
 * The GeeTest v4 answers, read without a browser: the challenge a `/load` body names and its
 * images, and the verdict a `/verify` body carries. The drag itself runs on real Chrome in
 * act-chrome.test.ts.
 */

const LOAD = "gcaptcha4.geetest.com/load?callback=geetest_1700000000000";
const VERIFY = "gcaptcha4.geetest.com/verify?callback=geetest_1700000000000";

describe("reading a GeeTest challenge", () => {
  it("names the type and the lot of a load", () => {
    const body = `geetest_1({"status":"success","data":{"captcha_type":"slide","lot_number":"abc-123"}})`;
    expect(readGeetest(body, LOAD)).toEqual({ kind: "load", challenge: { type: "slide", lotNumber: "abc-123" } });
  });

  it("reads the beta types the same way", () => {
    for (const type of ["nine", "winlinze", "canvas", "ai"]) {
      const body = `cb({"status":"success","data":{"captcha_type":"${type}"}})`;
      expect(readGeetest(body, LOAD)).toEqual({ kind: "load", challenge: { type } });
    }
  });

  it("is not a challenge when the body is not JSONP", () => {
    expect(readGeetest("<html>error</html>", LOAD)).toBeUndefined();
    expect(readGeetest("{}", "https://example.com/load")).toBeUndefined();
  });

  it("decodes the two images the load carries", () => {
    const bytes = Uint8Array.from([1, 2, 3, 250]);
    const base64 = Buffer.from(bytes).toString("base64");
    const images = geetestImages({ data: { bg: base64, slice: base64 } });
    expect(Array.from(images.bg!)).toEqual([1, 2, 3, 250]);
    expect(Array.from(images.slice!)).toEqual([1, 2, 3, 250]);
    expect(geetestImages({ data: {} })).toEqual({});
  });
});

describe("the last challenge the page asked for", () => {
  it("takes what a refresh brought over what the page served while loading", () => {
    // The loop and the policy's beta refusal read this one function, so a beta type learned on a
    // refresh is refused there too; a slide keeps its own path.
    const early = { type: "slide" } as const;
    const served = { type: "slide" } as const;
    const refreshed = { type: "nine" } as const;
    expect(lastChallenge({}, {}, early)?.type).toBe("slide");
    expect(lastChallenge({}, { challenge: served }, early)?.type).toBe("slide");
    expect(lastChallenge({ value: refreshed }, { challenge: served }, early)?.type).toBe("nine");
  });
});

describe("reading a GeeTest verdict", () => {
  it("passes on success, fails on fail and asks again otherwise", () => {
    expect(readGeetest(`cb({"status":"success","data":{"result":"success","seccode":{}}})`, VERIFY)).toEqual({
      kind: "verify",
      verdict: { state: "passed" },
    });
    expect(readGeetest(`cb({"status":"success","data":{"result":"fail"}})`, VERIFY)).toEqual({
      kind: "verify",
      verdict: { state: "failed" },
    });
    expect(readGeetest(`cb({"status":"success","data":{"result":"forbidden"}})`, VERIFY)).toEqual({
      kind: "verify",
      verdict: { state: "failed" },
    });
    expect(readGeetest(`cb({"status":"success","data":{}})`, VERIFY)).toEqual({
      kind: "verify",
      verdict: { state: "asked-again" },
    });
  });
});

/**
 * A page stand-in for the solver: no network events (`on`/`off` do nothing) and a slider that a
 * drag moves. The tab's requests are given to the solver instead, as captcha.ts gives them.
 */
// No case may depend on whoever runs it: the solver pair comes from the environment unless a case
// sets its own, and an ambient pair would turn a loop case into the hand-off refusal (the #1229
// lesson with DISPLAY). Each case that wants a solver names one.
beforeEach(() => {
  vi.stubEnv("TURNO_BROWSER_CAPTCHA_ENDPOINT", "");
  vi.stubEnv("TURNO_BROWSER_CAPTCHA_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function fakePage() {
  const drags: { down: boolean; x: number }[] = [];
  let down = false;
  const slider = {
    first: () => ({
      boundingBox: async () => ({ x: 0, y: 0, width: 40, height: 40 }),
      click: async () => undefined,
    }),
    boundingBox: async () => ({ x: 0, y: 0, width: 40, height: 40 }),
    click: async () => undefined,
  };
  const page = {
    on: () => undefined,
    off: () => undefined,
    evaluate: async () => 0,
    url: () => "https://example.com/signup",
    mouse: {
      move: async (x: number) => drags.push({ down, x }),
      down: async () => {
        down = true;
      },
      up: async () => {
        down = false;
      },
    },
    locator: () => slider,
    context: () => ({}),
  };
  return { page, drags };
}

/** The piece's stripe at x 120 of a 200 by 90 background, and the piece cut from it. */
function slideImages(): { bg: string; slice: string } {
  const stripe = (y: number): [number, number, number] => [200 + (y % 40), 120 + (y % 40), 60];
  const at = (x: number, y: number): [number, number, number] => (x >= 120 && x < 160 ? stripe(y) : [8, 8, 8]);
  return {
    bg: Buffer.from(pngBytes(200, 90, at)).toString("base64"),
    slice: Buffer.from(pngBytes(40, 40, (_x, y) => stripe(y))).toString("base64"),
  };
}

// The slide's answer is the native core's outline scan: without the addon the solver refuses up
// front, on purpose, so these cases run only where `pnpm native:build` ran (as the oracle does).
const native = plannerSource() === "native";

describe("a GeeTest the browser does not answer", () => {
  // v3 is decided from the page's own traffic, before any addon check, so this runs in every lane.
  it("names a v3 GeeTest for what it is, and sends nothing", async () => {
    const realFetch = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async () => {
      asked += 1;
      throw new Error("no request may be sent");
    }) as typeof fetch;
    try {
      const run = await solveGeetest({
        page: fakePage().page as never,
        requests: async () => [
          { url: "https://api.geetest.com/get.php?gt=0123456789abcdef0123456789abcdef&challenge=abc" },
        ],
        context: {} as never,
        input: { remember: () => undefined } as never,
        identity: { id: "slide", env: {} },
        settings: { consent: "full", captchaLocal: { geetest: "on" } },
        timeoutMs: 300,
        maxTotalMs: 1_500,
      });
      expect(run.refusal).toBe("this is GeeTest v3, which this browser does not answer. Hand it to the person");
      // The marker, not the text, is what keeps the caller from wrapping it again (B1).
      expect(run.final).toBe(true);
      expect(asked).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      resetPlanners();
    }
  });
});

describe.runIf(native)(
  "a GeeTest answered from the tab's own requests (addon lane: runs where pnpm native:build ran)",
  () => {
    const call = (requests: TabRequest[]) =>
      solveGeetest({
        page: fakePage().page as never,
        requests: async () => requests,
        context: {} as never,
        input: { remember: () => undefined } as never,
        identity: { id: "slide", env: {} },
        settings: { consent: "full", captchaLocal: { geetest: "on" } },
        timeoutMs: 300,
        maxTotalMs: 1_500,
      });
    const load = (type: string) => ({
      url: "https://gcaptcha4.geetest.com/load?callback=cb",
      body: async () => {
        const { bg, slice } = slideImages();
        return `cb({"status":"success","data":{"captcha_type":"${type}","lot_number":"l","bg":"${bg}","slice":"${slice}"}})`;
      },
    });

    it("tries the loaded challenge before asking for a new one", async () => {
      // The tab's own button geometry stands in for the answer: what this proves is that the
      // challenge read from the loaded page is the one answered.
      const { page, drags } = fakePage();
      // No solver named: a slide keeps the loop's answer with or without one (its own case below),
      // and naming none keeps this case to the loop alone.
      const run = await solveGeetest({
        page: page as never,
        requests: async () => [{ url: "https://example.com/signup" }, load("slide")],
        context: {} as never,
        input: { remember: () => undefined } as never,
        identity: { id: "slide", env: {} },
        settings: { consent: "full", captchaLocal: { geetest: "on" } },
        timeoutMs: 2_000,
      });
      expect(run.verdict).toEqual({ state: "asked-again" });
      expect(drags.length).toBeGreaterThan(2);
      expect(drags.some((d) => d.down)).toBe(true);
    });

    it("reads the verdict from a verify the tab holds", async () => {
      const run = await call([
        load("slide"),
        {
          url: "https://gcaptcha4.geetest.com/verify",
          body: async () => 'cb({"status":"success","data":{"result":"success"}})',
        },
      ]);
      expect(run.verdict).toEqual({ state: "passed" });
    });

    it("tries the fresh lot a refused drag brings, and gives up after three misses", async () => {
      // The page keeps asking for a new lot and keeps refusing: three drags, then the refusal stands.
      const loads: { url: string; body: () => Promise<string> }[] = [load("slide")];
      let verifies = 0;
      const requests = [
        ...loads,
        {
          url: "https://gcaptcha4.geetest.com/verify",
          body: async () => 'cb({"status":"success","data":{"result":"fail"}})',
        },
      ];
      const next = async () => {
        verifies += 1;
        // Each new lot is a lot number of its own, as the widget asks for a new one.
        const fresh = load("slide");
        const body = fresh.body;
        fresh.body = async () => (await body()).replace('"lot_number":"l"', `"lot_number":"l${verifies}"`);
        requests.splice(1, 0, fresh);
        return requests;
      };
      const { page } = fakePage();
      const run = await solveGeetest({
        page: page as never,
        requests: next,
        context: {} as never,
        input: { remember: () => undefined } as never,
        identity: { id: "slide", env: {} },
        settings: { consent: "full", captchaLocal: { geetest: "on" } },
        timeoutMs: 50,
        maxTotalMs: 3_000,
      });
      expect(run.verdict).toEqual({ state: "failed" });
      // The page asked for fresh lots and the loop read them before giving up.
      expect(verifies).toBeGreaterThan(1);
      expect(MAX_MISSES).toBe(3);
    });

    it("refuses a beta type at the point where a task used to be sent, and sends none", async () => {
      // The switch is on and the addon is loaded, so the call reaches the task's point; there it
      // refuses, and nothing is fetched. Main sent a Turnstile task with an empty key from here.
      const realFetch = globalThis.fetch;
      const asked: string[] = [];
      globalThis.fetch = (async (url: string | URL) => {
        asked.push(String(url));
        throw new Error("no request may be sent");
      }) as typeof fetch;
      const env = { TURNO_BROWSER_CAPTCHA_ENDPOINT: "https://s.example.com", TURNO_BROWSER_CAPTCHA_KEY: "k" };
      try {
        const run = await solveGeetest({
          page: fakePage().page as never,
          requests: async () => [load("nine")],
          context: {} as never,
          input: { remember: () => undefined } as never,
          identity: { id: "slide", env },
          settings: { consent: "full", captchaLocal: { geetest: "on" } },
          timeoutMs: 300,
          maxTotalMs: 1_500,
        });
        expect(run.refusal).toBe(
          "this browser did not answer this GeeTest challenge, and a solver's answer cannot be handed to the page yet. Hand it to the person",
        );
        expect(run.final).toBe(true);
        expect(asked).toEqual([]);
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  },
);

describe("the piece's place in the frame", () => {
  it("reads the slice's top against the window's, and zero without them", async () => {
    const { pieceOffset } = await import("../src/geetest.js");
    const withBoxes = { evaluate: async () => 37 } as never;
    expect(await pieceOffset(withBoxes)).toBe(37);
    const without = { evaluate: async () => 0 } as never;
    expect(await pieceOffset(without)).toBe(0);
  });
});

// The beta refusal needs no addon: it is decided before the slide is looked for, so this runs in
// every lane.
describe("a beta GeeTest the policy names", () => {
  const betaLoad = (type: string) => ({
    url: "https://gcaptcha4.geetest.com/load?callback=cb",
    body: async () => `cb({"status":"success","data":{"captcha_type":"${type}","lot_number":"l"}})`,
  });
  it("refuses a beta type before the solver, and sends it nothing", async () => {
    const run = await solveGeetest({
      page: { on: () => undefined, off: () => undefined, evaluate: async () => 0 } as never,
      requests: async () => [betaLoad("nine")],
      context: {} as never,
      input: { remember: () => undefined } as never,
      identity: { id: "slide", env: {} },
      settings: {
        consent: "full",
        // Fallback keeps the slide off, so the refusal can only come from the policy, and the
        // solver is the one a solve would reach.
        captchaLocal: { geetest: "fallback" },
        captcha: { provider: "task-api", endpoint: "https://s.example.com", key: "keychain:s" },
      },
      policy: ["captcha:geetest-beta"],
      timeoutMs: 300,
      maxTotalMs: 1_500,
    });
    // The refusal names the policy, and it is final: the caller shows it as it is.
    expect(run.refusal).toContain("captcha:geetest-beta");
    expect(run.final).toBe(true);
  });

  it("keeps a slide with only the beta types named", async () => {
    const run = await solveGeetest({
      page: { on: () => undefined, off: () => undefined, evaluate: async () => 0 } as never,
      requests: async () => [betaLoad("slide")],
      context: {} as never,
      input: { remember: () => undefined } as never,
      identity: { id: "slide", env: {} },
      settings: { consent: "full", captchaLocal: { geetest: "on" } },
      policy: ["captcha:geetest-beta"],
      timeoutMs: 300,
      maxTotalMs: 1_500,
    });
    expect(run.refusal ?? "").not.toContain("captcha:geetest-beta");
    // The control: with a solver named, the slide reaches the path where a task used to be sent,
    // so the beta case's silence above is a refusal and not a path that never got there. A slide
    // the loop read keeps the loop's own answer there, and no task goes out.
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      asked.push(String(url));
      const body = String(url).includes("createTask")
        ? { errorId: 0, taskId: 1 }
        : { errorId: 0, status: "ready", solution: { gRecaptchaResponse: "t" } };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const env = { TURNO_BROWSER_CAPTCHA_ENDPOINT: "https://s.example.com", TURNO_BROWSER_CAPTCHA_KEY: "k" };
    try {
      const control = await solveGeetest({
        page: {
          on: () => undefined,
          off: () => undefined,
          evaluate: async () => 0,
          url: () => "https://shop.example.com/signup",
        } as never,
        requests: async () => [betaLoad("slide")],
        context: {} as never,
        input: { remember: () => undefined } as never,
        identity: { id: "slide", env },
        // No switch and no consent: the slide is not played, so the solver is the only path.
        settings: {},
        policy: ["captcha:geetest-beta"],
        timeoutMs: 300,
        maxTotalMs: 1_500,
      });
      expect(control.refusal ?? "").not.toContain("captcha:geetest-beta");
      expect(control.refusal).toBeUndefined();
      expect(control.verdict).toEqual({ state: "asked-again" });
      expect(asked).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("a GeeTest the browser cannot answer, with a solver configured", () => {
  let asked: string[] = [];
  const realFetch = globalThis.fetch;
  const standIn = () =>
    (async (url: string | URL) => {
      asked.push(String(url));
      const body = String(url).includes("createTask")
        ? { errorId: 0, taskId: 1 }
        : { errorId: 0, status: "ready", solution: { gRecaptchaResponse: "t" } };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  const env = { TURNO_BROWSER_CAPTCHA_ENDPOINT: "https://s.example.com", TURNO_BROWSER_CAPTCHA_KEY: "k" };

  it("names a v3 GeeTest for what it is, and sends nothing", async () => {
    asked = [];
    globalThis.fetch = standIn();
    try {
      const run = await solveGeetest({
        page: { on: () => undefined, off: () => undefined, evaluate: async () => 0 } as never,
        requests: async () => [
          { url: "https://api.geetest.com/get.php?gt=0123456789abcdef0123456789abcdef&challenge=abc" },
        ],
        context: {} as never,
        input: { remember: () => undefined } as never,
        identity: { id: "slide", env },
        // No switch: the slide is not played, and the version is named before anything else.
        settings: {},
        timeoutMs: 300,
        maxTotalMs: 1_000,
      });
      expect(run.refusal).toContain("this is GeeTest v3, which this browser does not answer");
      expect(asked).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("a GeeTest with the switch off and the beta entry named", () => {
  const load = (type: string) => ({
    url: "https://gcaptcha4.geetest.com/load?callback=cb",
    body: async () => `cb({"status":"success","data":{"captcha_type":"${type}","lot_number":"l"}})`,
  });
  const ask = (type: string | undefined) =>
    solveGeetest({
      page: { on: () => undefined, off: () => undefined, evaluate: async () => 0 } as never,
      requests: async () => (type === undefined ? [] : [load(type)]),
      context: {} as never,
      input: { remember: () => undefined } as never,
      identity: { id: "slide", env: {} },
      settings: { consent: "full", captchaLocal: { geetest: "off" } },
      policy: ["captcha:geetest-beta"],
      timeoutMs: 300,
      maxTotalMs: 1_000,
    });

  it("refuses a slide for its switch, not the beta entry's", async () => {
    // The slide is captcha:geetest's, and its switch is off: the exact sentence says the switch,
    // never the beta entry, which does not govern it.
    const run = await ask("slide");
    expect(run.refusal).toBe("the slide was not answered: captchaLocal.geetest is off. Hand it to the person");
  });

  it("says only the addon when the switch is on and the outline is what is missing", async () => {
    // The switch-on path's own refusal, with the twins in use: "captchaLocal.geetest is on" is not
    // a reason it was not answered, so the sentence carries only the addon.
    const before = process.env.TURNO_BROWSER_NATIVE;
    process.env.TURNO_BROWSER_NATIVE = "off";
    resetPlanners();
    try {
      const run = await solveGeetest({
        page: { on: () => undefined, off: () => undefined, evaluate: async () => 0 } as never,
        requests: async () => [],
        context: {} as never,
        input: { remember: () => undefined } as never,
        identity: { id: "slide", env: {} },
        settings: { consent: "full", captchaLocal: { geetest: "on" } },
        timeoutMs: 300,
        maxTotalMs: 1_000,
      });
      expect(run.refusal).toBe(
        "the slide was not answered: its outline needs the native addon (TURNO_BROWSER_NATIVE=off); build it with pnpm native:build. Hand it to the person",
      );
    } finally {
      if (before === undefined) delete process.env.TURNO_BROWSER_NATIVE;
      else process.env.TURNO_BROWSER_NATIVE = before;
      resetPlanners();
    }
  });

  it("says the switch, and the addon only when the outline needs it", async () => {
    // The sentence is built from the state that holds the slide: the switch is always said, the
    // addon clause only with the twins in use, and the text never asks to build what is loaded.
    const before = process.env.TURNO_BROWSER_NATIVE;
    const restores = () => {
      if (before === undefined) delete process.env.TURNO_BROWSER_NATIVE;
      else process.env.TURNO_BROWSER_NATIVE = before;
      resetPlanners();
    };
    try {
      process.env.TURNO_BROWSER_NATIVE = "off";
      resetPlanners();
      const without = await ask("slide");
      expect(without.refusal).toContain("captchaLocal.geetest is off");
      expect(without.refusal).toContain("pnpm native:build");

      process.env.TURNO_BROWSER_NATIVE = "on";
      resetPlanners();
      const withAddon = await ask("slide");
      expect(withAddon.refusal).toContain("captchaLocal.geetest is off");
      expect(withAddon.refusal ?? "").not.toContain("not loaded");
      expect(withAddon.refusal ?? "").not.toContain("pnpm native:build");
      expect(plannerSource()).toBe("native");
    } finally {
      restores();
    }
  });

  it("keeps naming the beta entry for a beta type", async () => {
    const run = await ask("nine");
    expect(run.refusal).toContain("captcha:geetest-beta");
  });

  it("keeps the beta entry's reason when no type was read", async () => {
    const run = await ask(undefined);
    expect(run.refusal).toContain("captcha:geetest-beta");
  });

  it("reads the page once and nothing else: no listener, no wait, no click", async () => {
    const calls = { on: 0, off: 0, evaluate: 0, requests: 0 };
    const run = await solveGeetest({
      page: {
        on: () => {
          calls.on += 1;
        },
        off: () => {
          calls.off += 1;
        },
        evaluate: async () => {
          calls.evaluate += 1;
        },
      } as never,
      requests: async () => {
        calls.requests += 1;
        return [load("slide")];
      },
      context: {} as never,
      input: { remember: () => undefined } as never,
      identity: { id: "slide", env: {} },
      settings: { consent: "full", captchaLocal: { geetest: "off" } },
      policy: ["captcha:geetest-beta"],
      timeoutMs: 300,
      maxTotalMs: 1_000,
    });
    expect(run.refusal).toContain("captchaLocal.geetest is off");
    // The v3 check reads the page's own traffic first (this page has none), then the switch: two
    // reads, and still no listener, no wait and no click.
    expect(calls).toEqual({ on: 0, off: 0, evaluate: 0, requests: 2 });
  });
});

describe("a GeeTest the core cannot read", () => {
  it("refuses the slide before it drags, and says what to build", async () => {
    const run = await solveGeetest({
      page: { on: () => undefined, off: () => undefined, evaluate: async () => 0 } as never,
      requests: async () => [],
      context: {} as never,
      input: { remember: () => undefined } as never,
      identity: { id: "slide", env: {} },
      settings: { consent: "full", captchaLocal: { geetest: "on" } },
      timeoutMs: 500,
      maxTotalMs: 2_000,
    });
    // With the addon the slide is answered (or its lot missed) and no refusal comes; without it,
    // the refusal names the build. This case reads no type, so it covers only the addon's own
    // refusal, which the read after the page's traffic repeats for every slide the policy leaves.
    if (!native) expect(run.refusal).toContain("pnpm native:build");
  });
});
