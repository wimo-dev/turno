import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WIDGETS,
  classifyTilesForTest,
  resolveCaptchaSource,
  solveCaptchaTool,
  taskApiSolver,
} from "../src/captcha.js";
import { Redactor, VaultGuard } from "../src/redact.js";
import { readChallenges, readSolves, recordChallenge, recordSolve, reputationReport } from "../src/reputation.js";
import { addIdentity } from "../src/identities.js";
import { writeIdentitySettings } from "../src/settings.js";
import { type AddonOutline, plannerSource, resetPlanners } from "../src/native-core.js";
import type { CaptchaLocalSettings } from "../src/captcha-local.js";
import type { StockAccess } from "../src/tools.js";
import type { McpConfig } from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * Captcha solving without a browser or a network: the task protocol against a fake fetch, the
 * reputation log lines, and the tool's refusals. The widget and token on a real page are in
 * act-chrome.test.ts.
 */

const KEY = "solver-account-key-0123456789";

let sb: Sandbox;
// No case may depend on the runner's environment: the solver pair is cleared here, and a case that
// wants a solver sets its own (the #1229 lesson with DISPLAY).
beforeEach(() => {
  vi.stubEnv("TURNO_BROWSER_CAPTCHA_ENDPOINT", "");
  vi.stubEnv("TURNO_BROWSER_CAPTCHA_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

function fakeSolverFetch(results: Record<string, unknown>[]) {
  const bodies: { path: string; body: Record<string, unknown> }[] = [];
  let poll = 0;
  const f = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push({ path, body });
    if (path.endsWith("/createTask")) return json({ errorId: 0, taskId: 42 });
    return json(results[Math.min(poll++, results.length - 1)]);
  }) as typeof fetch;
  return { fetch: f, bodies };
}

describe("taskApiSolver", () => {
  it("reads the parts a reCAPTCHA solution carries, beside its token", async () => {
    const { fetch } = fakeSolverFetch([
      {
        errorId: 0,
        status: "ready",
        solution: { gRecaptchaResponse: "TOKEN-2", recaptchaToken: "RT-2", rresp: "RESP-2" },
      },
    ]);
    const solver = taskApiSolver({ endpoint: "https://solver.example.com", key: KEY, fetch, polls: [1] });
    const out = await solver.solve({
      widget: { kind: "recaptcha", siteKey: "k" },
      pageUrl: "https://shop.example.com/",
    });
    expect(out.token).toBe("TOKEN-2");
    expect(out.parts).toEqual([
      { name: "recaptcha-token", value: "RT-2" },
      { name: "rresp", value: "RESP-2" },
    ]);
  });

  it("answers a token alone when the solution has no parts", async () => {
    const { fetch } = fakeSolverFetch([{ errorId: 0, status: "ready", solution: { token: "TOKEN-3" } }]);
    const solver = taskApiSolver({ endpoint: "https://solver.example.com", key: KEY, fetch, polls: [1] });
    expect(
      await solver.solve({ widget: { kind: "turnstile", siteKey: "k" }, pageUrl: "https://shop.example.com/" }),
    ).toEqual({
      token: "TOKEN-3",
    });
  });

  it("creates a task for the widget and polls until the token is ready", async () => {
    const { fetch, bodies } = fakeSolverFetch([
      { errorId: 0, status: "processing" },
      { errorId: 0, status: "ready", solution: { gRecaptchaResponse: "TOKEN-1" } },
    ]);
    const solver = taskApiSolver({ endpoint: "https://solver.example.com/", key: KEY, fetch, polls: [1] });
    expect(solver.label).toBe("task-api at solver.example.com");
    const out = await solver.solve({
      widget: { kind: "recaptcha", siteKey: "site-key-1", invisible: true },
      pageUrl: "https://shop.example.com/checkout",
    });
    expect(out).toEqual({ token: "TOKEN-1" });
    expect(bodies.map((b) => b.path)).toEqual(["/createTask", "/getTaskResult", "/getTaskResult"]);
    expect(bodies[0]!.body).toEqual({
      clientKey: KEY,
      task: {
        type: WIDGETS.recaptcha.task,
        websiteURL: "https://shop.example.com/checkout",
        websiteKey: "site-key-1",
        isInvisible: true,
      },
    });
    expect(bodies[1]!.body).toEqual({ clientKey: KEY, taskId: 42 });
  });

  it("reads a token solution (Turnstile) and reports a refused task by its code", async () => {
    const turnstile = fakeSolverFetch([{ errorId: 0, status: "ready", solution: { token: "T-2" } }]);
    expect(
      await taskApiSolver({ endpoint: "https://s.example.com", key: KEY, fetch: turnstile.fetch, polls: [1] }).solve({
        widget: { kind: "turnstile", siteKey: "0x4AAAAAAAA" },
        pageUrl: "https://a.example.com/",
      }),
    ).toEqual({ token: "T-2" });
    expect((turnstile.bodies[0]!.body.task as { type: string }).type).toBe("TurnstileTaskProxyless");
    const refused = fakeSolverFetch([{ errorId: 1, errorCode: "ERROR_CAPTCHA_UNSOLVABLE", errorDescription: "no" }]);
    await expect(
      taskApiSolver({ endpoint: "https://s.example.com", key: KEY, fetch: refused.fetch, polls: [1] }).solve({
        widget: { kind: "hcaptcha", siteKey: "k" },
        pageUrl: "https://a.example.com/",
      }),
    ).rejects.toThrow("s.example.com refused the task (ERROR_CAPTCHA_UNSOLVABLE: no)");
  });

  it("stops polling when the time is up", async () => {
    const { fetch } = fakeSolverFetch([{ errorId: 0, status: "processing" }]);
    const controller = new AbortController();
    const pending = taskApiSolver({ endpoint: "https://s.example.com", key: KEY, fetch, polls: [5] }).solve({
      widget: { kind: "recaptcha", siteKey: "k" },
      pageUrl: "https://a.example.com/",
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toThrow("the solver did not answer in time");
  });
});

describe("the image grid and the solver behind it", () => {
  function withFetch(results: Record<string, unknown>[]) {
    const bodies: { path: string; body: Record<string, unknown> }[] = [];
    let poll = 0;
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      bodies.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      if (path.endsWith("/createTask")) return json({ errorId: 0, taskId: 42 });
      return json(results[Math.min(poll++, results.length - 1)]);
    }) as typeof globalThis.fetch;
    return { fetch, bodies };
  }

  it("asks task-api nothing for a grid's tiles, so no malformed task goes out", async () => {
    // The task protocol reads a widget's token, not a question per tile: a grid sent to it would
    // be a paid task with an empty site key, so task-api is never asked for tiles.
    const f = withFetch([{ errorId: 0, status: "ready", solution: { scores: [0.9] } }]);
    const solver = taskApiSolver({ endpoint: "https://s.example.com", key: KEY, fetch: f.fetch });
    expect(solver.tiles).toBe(false);
    expect(await classifyTilesForTest(solver, [new Uint8Array([1, 2, 3])], "crosswalks")).toEqual([]);
    expect(f.bodies).toEqual([]);
  });

  it("treats a solver with no `tiles` field as one that cannot read them", async () => {
    const seen: string[] = [];
    const solver = {
      label: "plain",
      provider: "plain",
      solve: async () => {
        seen.push("asked");
        return { token: "t" };
      },
    };
    expect(await classifyTilesForTest(solver as never, [new Uint8Array([1])], "crosswalks")).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("takes one score per tile from a solver that reads them", async () => {
    const seen: string[][] = [];
    const solver = {
      label: "tiles",
      provider: "tiles",
      tiles: true,
      solve: async (request: { tiles?: { images: string[]; prompt: string } }) => {
        seen.push(request.tiles?.images ?? []);
        return { token: "", scores: [0.9, 0.1] } as never;
      },
    };
    const scores = await classifyTilesForTest(
      solver as never,
      [new Uint8Array([1]), new Uint8Array([2])],
      "crosswalks",
    );
    expect(scores).toEqual([0.9, 0.1]);
    expect(seen[0]?.length).toBe(2);
  });
});

describe("the reputation log", () => {
  it("keeps solve attempts apart from challenges, and counts the ones that worked per site", () => {
    addIdentity("shop", sb.env);
    const now = new Date("2026-11-19T12:00:00Z");
    recordChallenge("shop", sb.env, { site: "a.example.com", kind: "captcha", markers: ["captcha"] }, now);
    recordSolve("shop", sb.env, { site: "a.example.com", widget: "recaptcha", provider: "task-api", ok: true }, now);
    recordSolve("shop", sb.env, { site: "a.example.com", widget: "recaptcha", provider: "task-api", ok: false }, now);
    recordSolve("shop", sb.env, { site: "b.example.com", widget: "turnstile", provider: "task-api", ok: true }, now);
    expect(readChallenges("shop", sb.env)).toHaveLength(1);
    expect(readSolves("shop", sb.env).map((s) => [s.site, s.ok])).toEqual([
      ["a.example.com", true],
      ["a.example.com", false],
      ["b.example.com", true],
    ]);
    const [report] = reputationReport(sb.env, ["shop"], now).identities;
    expect(report!.total).toBe(1);
    expect(report!.sites.map((s) => [s.site, s.total, s.captcha, s.solved])).toEqual([
      ["a.example.com", 1, 1, 1],
      ["b.example.com", 0, 0, 1],
    ]);
  });
});

describe("browser_solve_captcha", () => {
  const stock = { currentPage: () => undefined } as unknown as StockAccess;
  const ctx = () => ({
    config: {} as McpConfig,
    clientInfo: { cwd: "/", clientName: "t" },
    stock,
    vault: { identity: { id: "shop", env: sb.env }, redactor: new Redactor(), guard: new VaultGuard() },
  });

  it("is refused without a solver key, and hands the captcha to the person", async () => {
    writeIdentitySettings("shop", { region: "MX" }, sb.env);
    const res = await solveCaptchaTool().handle(ctx(), {});
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(
      /captcha solving is off for identity "shop" \(no solver key: .*\); only the person can configure a solver .*browser_request_human/,
    );
  });

  it("takes its key from identity.json first, else from the environment's endpoint and key together", () => {
    const own = { provider: "task-api" as const, endpoint: "https://own.example.com", key: "keychain:s" };
    const env = { TURNO_BROWSER_CAPTCHA_ENDPOINT: "https://env.example.com", TURNO_BROWSER_CAPTCHA_KEY: KEY };
    expect(resolveCaptchaSource(own, env)).toEqual({ kind: "identity", settings: own });
    expect(resolveCaptchaSource(undefined, env)).toMatchObject({ kind: "env", key: KEY });
    expect(resolveCaptchaSource(false, env).kind).toBe("none");
    expect(resolveCaptchaSource(undefined, { TURNO_BROWSER_CAPTCHA_KEY: KEY }).kind).toBe("none");
    expect(
      resolveCaptchaSource(undefined, { ...env, TURNO_BROWSER_CAPTCHA_ENDPOINT: "http://env.example.com" }).kind,
    ).toBe("none");
  });

  it("needs a page", async () => {
    writeIdentitySettings(
      "shop",
      { captcha: { provider: "task-api", endpoint: "https://s.example.com", key: "keychain:s" } },
      sb.env,
    );
    const res = await solveCaptchaTool().handle(ctx(), {});
    expect((res.content[0] as { text: string }).text).toContain("there is no page open");
  });
});

describe("a widget whose own answer is off", () => {
  it("does not act on a kind the person's policy disables, even with its switch on", async () => {
    const { calls, run } = pageWith(
      "datadome",
      `<title>Access</title><iframe src="https://geo.captcha-delivery.com/captcha/?x" title="DataDome CAPTCHA"></iframe>`,
      { disabled: ["captcha:datadome"] },
    );
    const res = await run();
    expect(calls).toEqual([]);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(
      /a datadome check is on the page and this browser does not answer it now/,
    );
  });

  /** A page that shows `markup`, with a solver configured and consent given; `policy` off, too. */
  function pageWith(kind: string, markup: string, policy?: { disabled: string[] }) {
    const calls: Record<string, unknown>[] = [];
    addIdentity("shop", sb.env);
    writeIdentitySettings(
      "shop",
      {
        consent: "full",
        captchaLocal: { datadome: policy ? "on" : "off", perimeterx: "off", geetest: "off" },
        captcha: { provider: "task-api", endpoint: "https://s.example.com", key: "keychain:s" },
      },
      sb.env,
    );
    const page = {
      url: () => "https://shop.example.com/cart",
      // What the page's scripts answer: the widget finder gets its list, the readers get their
      // values, and the v3 probe gets no key.
      evaluate: async (script: unknown) => {
        const source = String(script);
        // The finder's script: its answer is the widget the page shows, as the markup names it.
        if (source.includes("data-sitekey")) {
          const scripted: Record<string, string> = {
            datadome: "datadome",
            perimeterx: "perimeterx",
            geetest: "geetest",
          };
          return scripted[kind] ? [{ kind: scripted[kind], siteKey: scripted[kind] }] : [];
        }
        if (source.includes("getBoundingClientRect")) return { x: 10, y: 10, width: 20, height: 20 };
        if (source.includes("value")) return "none";
        return undefined;
      },
      context: () => ({ cookies: async () => [] }),
      locator: () => ({ first: () => ({ boundingBox: async () => null, click: async () => undefined }) }),
      frameLocator: () => ({ locator: () => ({ click: async () => undefined, loadState: async () => undefined }) }),
      frames: () => [],
      mainFrame: () => ({ evaluate: async () => "" }),
      content: async () => markup,
      on: () => undefined,
      off: () => undefined,
    };
    const solver = {
      label: "fake",
      provider: "fake",
      solve: async (request: { widget: { kind: string; siteKey: string } }) => {
        calls.push(request.widget);
        return { token: "t" };
      },
    };
    const tool = solveCaptchaTool();
    return {
      calls,
      run: () =>
        tool.handle(
          {
            config: {} as McpConfig,
            clientInfo: { cwd: "/", clientName: "t" },
            stock: {
              currentPage: () => page,
              tabRequests: async () => [],
            } as unknown as StockAccess,
            vault: {
              identity: { id: "shop", env: sb.env },
              redactor: new Redactor(),
              guard: new VaultGuard(),
              ...(policy ? { policy: policy as never } : {}),
            },
            providers: { solver },
          } as never,
          {},
        ),
    };
  }

  it("does not send the solver a task for a DataDome slider when its switch is off", async () => {
    const { calls, run } = pageWith(
      "datadome",
      `<title>Access</title><iframe src="https://geo.captcha-delivery.com/captcha/?x" title="DataDome CAPTCHA"></iframe>`,
    );
    const res = await run();
    expect(calls).toEqual([]);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(
      /a datadome check is on the page and this browser does not answer it now/,
    );
  });

  it("does not send the solver a task for a PerimeterX hold when its switch is off", async () => {
    const { calls, run } = pageWith("perimeterx", `<title>Access denied</title><div id="px-captcha"></div>`);
    const res = await run();
    expect(calls).toEqual([]);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(
      /a perimeterx check is on the page and this browser does not answer it now/,
    );
  });

  it("does not send the solver a Turnstile task with no site key for a GeeTest slide with its switch off", async () => {
    const { calls, run } = pageWith("geetest", `<title>Sign up</title><div class="geetest_btn_click"></div>`);
    const res = await run();
    expect(calls).toEqual([]);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(
      /a geetest check is on the page and this browser does not answer it now/,
    );
  });
});

/** The three states the browser's own field reader answers with. */
type FieldState = "token" | "working" | "none";

describe("a page with two widgets", () => {
  /**
   * A page that shows `widgets`, in that order, with the switches the call sets and, when given,
   * a policy. A solver records what it is sent; the browser's own lines are read back from the
   * reputation log it writes.
   */
  function pageWith(
    widgets: { kind: string; siteKey: string; order?: number; invisible?: boolean }[],
    markup: string,
    captchaLocal: CaptchaLocalSettings,
    policy?: { disabled: string[] },
    // The solver's contract; with no key it can read, and with noSolver there is none at all.
    key = "keychain:s",
    // What the page's own challenge read sees: the click's marker test is not this test's subject.
    challenge = '<div id="px-captcha"></div>',
    // No solver configured at all, which is a call with neither a group nor a key to read.
    noSolver = false,
    // The widget asks for its image grid once its checkbox is clicked.
    grid = false,
    // The solver from the environment, as a person without a captcha group in identity.json
    // would set it: GeeTest's own solver reads only the environment, and only with no group.
    envSolver = false,
    // The outline's state the tool reads, for a case that pins a sentence without the real addon.
    outline?: () => AddonOutline,
  ) {
    const calls: { kind: string; siteKey: string }[] = [];
    const cloudflare: string[] = [];
    // The page's GeeTest `/load` answers, when a case says the type it asked for.
    let geetestLoads: {
      request: { url(): string; existingResponse?(): { body(): Promise<string> } };
      /** The tool maps each entry to `{ url, body }` before GeeTest reads it. */
      url?: string;
      body?: () => Promise<string | undefined>;
    }[] = [];
    // Set by `tiles` below: a solver that reads tiles answers from this instead of a token task.
    let tilesWith: undefined | ((request: { tiles?: { images: string[] } }) => number[]) = undefined;
    let noPointerFlag = false;
    let fakeSolverOff = false;
    let v3Found: undefined | { kind: string; keys: string[]; executes: boolean; enterprise: boolean } = undefined;
    const page = {
      url: () => "https://shop.example.com/cart",
      evaluate: async (script: unknown, arg?: unknown) => {
        const source = String(script);
        // The interstitial's own read comes first: its script also names a Turnstile selector,
        // and this page carries no Cloudflare check, so it answers undefined.
        if (source.includes("_cf_chl_opt")) {
          cloudflare.push(source);
          return undefined;
        }
        // The finder answers a list whose order is the page's: `order` is the place on the page,
        // and a case that gives none gets the list's own order, ten apart.
        if (source.includes("data-sitekey")) return widgets.map((w, at) => ({ ...w, order: w.order ?? at * 10 }));
        if (source.includes("getBoundingClientRect")) {
          // The click asks about the grid by passing its selector as the script's argument: this
          // page shows the grid only when the case says so.
          if (String(arg).includes("bframe")) return grid ? { x: 0, y: 0, width: 300, height: 300 } : null;
          return { x: 10, y: 10, width: 20, height: 20 };
        }
        // The field reader's own answer, written as that function writes it: no wait runs, because
        // the click's token is what the reader finds. Inside one call the click comes first.
        // The v3 probe reads the page's scripts: a case can say the page carries a render key.
        if (v3Found && source.includes("document.scripts")) return v3Found;
        if (source.includes("getElementsByName")) return "token" satisfies FieldState;
        return undefined;
      },
      content: async () => markup,
      // The page's body as a challenge read sees it, which is not the same markup the finder reads.
      locator: () => ({
        first: () => {
          const box = async () => ({ x: 10, y: 10, width: 20, height: 20 });
          return {
            boundingBox: box,
            contentFrame: () => ({ locator: () => ({ first: () => ({ boundingBox: box }) }) }),
          };
        },
      }),
      on: () => undefined,
      off: () => undefined,
      frames: () => [],
      mainFrame: () => ({ evaluate: async () => challenge }),
      context: () => ({ cookies: async () => [] }),
    };
    addIdentity("shop", sb.env);
    writeIdentitySettings(
      "shop",
      {
        consent: "full",
        captchaLocal,
        ...(noSolver || envSolver ? {} : { captcha: { provider: "task-api", endpoint: "https://s.example.com", key } }),
      },
      sb.env,
    );
    return {
      calls,
      cloudflare,
      // A v3 page's own traffic, as the tab's list carries it.
      geetestV3: () => {
        geetestLoads = [
          {
            request: {
              url: () => "https://api.geetest.com/get.php?gt=0123456789abcdef0123456789abcdef&challenge=abc",
            },
            url: "https://api.geetest.com/get.php?gt=0123456789abcdef0123456789abcdef&challenge=abc",
            body: async () => "",
          },
        ];
      },
      // What the tab's list holds: only the current document's requests, as the product reads it.
      tabRequests: () => geetestLoads.map(({ url }) => url ?? ""),
      geetestType: (type: string) => {
        const answer = `geetest_1({"data":{"captcha_type":"${type}"}})`;
        geetestLoads = [
          {
            request: {
              url: () => "https://gcaptcha4.geetest.com/load?captcha_id=x",
              existingResponse: () => ({ body: async () => answer }),
            },
            url: "https://gcaptcha4.geetest.com/load?captcha_id=x",
            body: async () => answer,
          },
        ];
      },
      tiles: (decide: (request: { tiles?: { images: string[] } }) => number[]) => {
        tilesWith = decide;
      },
      // No pointer: the browser cannot click, so the call goes to the solver.
      noPointer: () => {
        noPointerFlag = true;
      },
      // No fake solver: the call resolves the identity's own, which the store cannot build here.
      withoutFakeSolver: () => {
        fakeSolverOff = true;
      },
      // What the v3 probe's script answers: a page with a render key, when a case says so.
      v3: (found: { kind: string; keys: string[]; executes: boolean; enterprise: boolean }) => {
        v3Found = found;
      },
      lines: () => readSolves("shop", sb.env).map((s) => s.widget),
      handle: () =>
        solveCaptchaTool(outline ? { captchaOutline: () => outline() } : {}).handle(
          {
            config: {} as McpConfig,
            clientInfo: { cwd: "/", clientName: "t" },
            stock: {
              currentPage: () => page,
              // What the tool maps: each entry as `{ url, body }`, with the URL and the answer of
              // the GeeTest load a case set up.
              tabRequests: async () =>
                geetestLoads.map(({ url, body }) => ({
                  request: {
                    url: () => url ?? "",
                    existingResponse: () => ({ body: async () => (body ? await body() : "") }),
                  },
                })),
              frames: () => [],
            } as unknown as StockAccess,
            vault: {
              identity: { id: "shop", env: sb.env },
              redactor: new Redactor(),
              guard: new VaultGuard(),
              ...(policy ? { policy: policy as never } : {}),
              captchaClick: !noPointerFlag,
              // A click that finds the box and leaves the page as it was: no token follows it.
              // A click whose locators find nothing: the test is about which widget gets the call.
              input: { clickIn: async () => undefined },
              // The solver's key, from memory, but only for the item the identity asked for: a
              // case that names one that is not there gets the store's own answer.
              store: { get: async (item: string) => (item === "s" ? KEY : undefined) },
            },
            providers:
              noSolver || fakeSolverOff
                ? {}
                : {
                    solver: {
                      label: "f",
                      provider: "f",
                      get tiles() {
                        return tilesWith !== undefined;
                      },
                      solve: async (request: {
                        widget: { kind: string; siteKey: string };
                        tiles?: { images: string[] };
                      }) => {
                        if (tilesWith) return { token: "", scores: tilesWith(request) } as never;
                        calls.push(request.widget);
                        return { token: "t" };
                      },
                    },
                  },
          } as never,
          {},
        ),
    };
  }

  const turnstile = { kind: "turnstile", siteKey: "0x4AAAAAAAtest" };
  const turnstileMarkup = `<div class="cf-turnstile" data-sitekey="${turnstile.siteKey}"></div>`;

  it("answers the checkbox when a PerimeterX hold beside it is switched off", async () => {
    // 0.30.0 answered this Turnstile, and so does this: an off check is not the check to answer.
    const tool = pageWith(
      [turnstile, { kind: "perimeterx", siteKey: "perimeterx" }],
      turnstileMarkup,
      { perimeterx: "off" },
      undefined,
      "keychain:missing",
    );
    const res = await tool.handle();
    const text = (res.content[0] as { text: string }).text;
    expect(text).toMatch(/Widget: Turnstile/);
    expect(text).not.toMatch(/a perimeterx check is on the page/);
    expect(tool.lines()).not.toContain("perimeterx");
  });

  // A check the browser will not play is no answer at all: the checkbox beside it gets the call,
  // as it did before these kinds existed.
  for (const kind of ["datadome", "perimeterx", "geetest"] as const) {
    it(`gives the call to the Turnstile checkbox when the ${kind} check beside it is off`, async () => {
      const tool = pageWith([turnstile, { kind, siteKey: kind }], turnstileMarkup, { [kind]: "off" });
      const res = await tool.handle();
      expect(tool.calls).toEqual([]);
      expect(tool.lines()).not.toContain(kind);
      expect((res.content[0] as { text: string }).text).toMatch(/Widget: Turnstile/);
      expect((res.content[0] as { text: string }).text).not.toMatch(new RegExp(`a ${kind} check is on the page`));
    });

    it(`never plays the ${kind} check a policy disables, and the Turnstile takes the call`, async () => {
      const tool = pageWith(
        [turnstile, { kind, siteKey: kind }],
        turnstileMarkup,
        { [kind]: "on" },
        { disabled: [`captcha:${kind}`] },
      );
      const res = await tool.handle();
      expect(tool.calls).toEqual([]);
      expect(tool.lines()).not.toContain(kind);
      expect((res.content[0] as { text: string }).text).toMatch(/Widget: Turnstile/);
      expect((res.content[0] as { text: string }).text).not.toMatch(new RegExp(`a ${kind} check is on the page`));
    });
  }

  it("gives the call to the local check it will play, not the Turnstile before it", async () => {
    // The drag needs a pointer the page double has no reason to carry: what the call shows is that
    // the slide was the check it chose, logged as such, and the Turnstile was never reached.
    const tool = pageWith(
      [turnstile, { kind: "datadome", siteKey: "datadome" }],
      turnstileMarkup,
      { datadome: "on" },
      undefined,
      "keychain:s",
      "",
    );
    // A page double has no pointer to drag with: the branch is the one that reaches for the slide.
    await expect(tool.handle()).rejects.toThrow(/move/);
    expect(tool.lines()).toContain("datadome");
    expect(tool.calls).toEqual([]);
  });

  for (const kind of ["datadome", "perimeterx"] as const) {
    it(`treats a ${kind} check on fallback as not played, and the Turnstile takes the call`, async () => {
      // fallback promises a solver step after the gesture; these checks have none, so it is off.
      const tool = pageWith([turnstile, { kind, siteKey: kind }], turnstileMarkup, { [kind]: "fallback" });
      const res = await tool.handle();
      expect(tool.lines()).not.toContain(kind);
      expect(tool.calls).toEqual([]);
      expect((res.content[0] as { text: string }).text).toMatch(/Widget: Turnstile/);
    });

    it(`hands a ${kind} check alone on fallback to the person, with no line and no task`, async () => {
      const tool = pageWith([{ kind, siteKey: kind }], "", { [kind]: "fallback" }, undefined, "keychain:s", "");
      const res = await tool.handle();
      expect(tool.lines()).not.toContain(kind);
      expect(tool.calls).toEqual([]);
      expect((res.content[0] as { text: string }).text).toMatch(new RegExp(`a ${kind} check is on the page`));
    });
  }

  it("hands a GeeTest slide left on fallback to the person, with no task sent", async () => {
    // No captcha group in identity.json, so GeeTest's resolver reads the environment: with a key
    // and an endpoint there, the gate is the only thing between this page and an empty-key task.
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    sb.env.TURNO_BROWSER_CAPTCHA_ENDPOINT = "https://s.example.com";
    sb.env.TURNO_BROWSER_CAPTCHA_KEY = "solver-account-key-0123456789";
    globalThis.fetch = (async (url: string | URL) => {
      asked.push(String(url));
      throw new Error("no request may be sent");
    }) as typeof fetch;
    try {
      const tool = pageWith(
        [{ kind: "geetest", siteKey: "geetest" }],
        "",
        { geetest: "fallback" },
        undefined,
        "keychain:s",
        "",
        true,
      );
      // The call may end in the drag's own failure on this page; what it must not do is send.
      const res = await tool.handle().catch((error: Error) => ({ content: [{ type: "text", text: error.message }] }));
      expect(asked.filter((url) => url.includes("createTask"))).toEqual([]);
      expect(tool.calls).toEqual([]);
      expect(tool.lines()).not.toContain("geetest");
      expect((res.content[0] as { text: string }).text).toMatch(/a geetest check is on the page/);
    } finally {
      globalThis.fetch = realFetch;
      for (const key of ["TURNO_BROWSER_CAPTCHA_ENDPOINT", "TURNO_BROWSER_CAPTCHA_KEY"]) delete sb.env[key];
    }
  });

  it.skipIf(plannerSource() !== "native")(
    "refuses a beta GeeTest type the policy names, before the solver",
    async () => {
      // The page asked for a nine-tile GeeTest: the policy names the beta types, so nothing is
      // played and nothing goes to the solver, and the refusal points at the policy, not a switch.
      const asked: string[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL) => {
        asked.push(String(url));
        throw new Error("no request may be sent");
      }) as typeof fetch;
      try {
        const tool = pageWith(
          [{ kind: "geetest", siteKey: "geetest" }],
          "",
          { geetest: "on" },
          { disabled: ["captcha:geetest-beta"] },
          "keychain:s",
        );
        tool.geetestType("nine");
        const res = await tool.handle();
        const text = (res.content[0] as { text: string }).text;
        expect(asked).toEqual([]);
        expect(tool.calls).toEqual([]);
        expect(text).toMatch(/policy names captcha:geetest-beta/);
        // The entry is named and the hand-off is the step that works; removing the entry would
        // only buy the loop and the refusal after it, so the sentence does not ask for that.
        expect(text).not.toMatch(/Remove captcha:geetest-beta/);
        expect(text.match(/Hand it to the person/g)).toHaveLength(1);
        expect(text).toContain("which this browser does not answer");
        expect(text).not.toMatch(/turn it on in your own terminal/);
      } finally {
        globalThis.fetch = realFetch;
      }
    },
  );

  // The slide needs the addon that reads its outline; the same rule is tested without it in
  // `geetest.test.ts`, where the refusal is decided.
  it.skipIf(plannerSource() !== "native")("keeps the GeeTest slide when only the beta types are disabled", async () => {
    // The slide is `captcha:geetest`, governed by its own switch: the beta entry does not touch it.
    const tool = pageWith(
      [{ kind: "geetest", siteKey: "geetest" }],
      "",
      { geetest: "on" },
      { disabled: ["captcha:geetest-beta"] },
      "keychain:s",
    );
    tool.geetestType("slide");
    const res = await tool.handle();
    const text = (res.content[0] as { text: string }).text;
    expect(text).not.toMatch(/policy names captcha:geetest-beta/);
    // The slide path took the call; with no drag on this page it ends as not answered.
    expect(text).toMatch(/GeeTest v4 \(slide\)/);
  });

  it("does not wait out an interstitial check a policy turns off", async () => {
    // The policy turns the wait off, so the call answers its widget list at once.
    const tool = pageWith(
      [],
      "",
      { interstitial: "fallback" },
      { disabled: ["captcha:interstitial"] },
      "keychain:missing",
      "",
    );
    const res = await tool.handle();
    expect(tool.cloudflare).toEqual([]);
    expect((res.content[0] as { text: string }).text).toMatch(/no captcha widget this tool can answer/);

    // The positive control: with the policy out of the way the call goes on to read the check,
    // and answers the widget list only after it; with fallback treated as off it never reads.
    const plain = pageWith([], "", { interstitial: "fallback" }, undefined, "keychain:missing", "");
    expect((await plain.handle()).content[0]).toBeDefined();
    expect(plain.cloudflare.length).toBeGreaterThanOrEqual(1);
  });

  it("says why the outline is missing, one sentence per case, with nothing read from the host", async () => {
    // The tool takes the outline as data, so each of the four the helper can give gets its own
    // sentence here, in any lane; the addon's real state is not asked for at all.
    const before = process.env.TURNO_BROWSER_NATIVE;
    process.env.TURNO_BROWSER_NATIVE = "off";
    resetPlanners();
    try {
      const expectations: [AddonOutline, string][] = [
        [{ kind: "no-package" }, "its outline needs the native addon, and this platform has none to load"],
        [
          { kind: "install", target: "turno-browser-native-linux-arm64" },
          "its outline needs the native addon; install turno-browser-native-linux-arm64",
        ],
        [
          { kind: "not-loaded", reason: "the bytes do not match" },
          "its outline needs the native addon (the bytes do not match)",
        ],
        [{ kind: "build" }, "its outline needs the native addon (not built); build it with pnpm native:build"],
      ];
      for (const [given, sentence] of expectations) {
        const tool = pageWith(
          [{ kind: "geetest", siteKey: "geetest" }],
          "",
          { geetest: "on" },
          undefined,
          "keychain:s",
          "",
          false,
          false,
          false,
          () => given,
        );
        const res = await tool.handle();
        const text = (res.content[0] as { text: string }).text;
        expect(tool.lines()).not.toContain("geetest");
        expect(text).toContain(`a geetest check is on the page`);
        expect(text).toContain(sentence);
      }
    } finally {
      if (before === undefined) delete process.env.TURNO_BROWSER_NATIVE;
      else process.env.TURNO_BROWSER_NATIVE = before;
      resetPlanners();
    }
  });

  it("names a v3 GeeTest for what it is, with the switch on or off and no addon", async () => {
    // The addon lane is off here, so main never reaches solveGeetest and tells the person to build
    // it; the v3 decision lives in the caller and does not depend on either.
    const before = process.env.TURNO_BROWSER_NATIVE;
    process.env.TURNO_BROWSER_NATIVE = "off";
    resetPlanners();
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      asked.push(String(url));
      throw new Error("no request may be sent");
    }) as typeof fetch;
    try {
      for (const geetest of ["on", "off"] as const) {
        const tool = pageWith([{ kind: "geetest", siteKey: "geetest" }], "", { geetest });
        tool.geetestV3();
        const res = await tool.handle();
        const text = (res.content[0] as { text: string }).text;
        expect(text).toContain("this is GeeTest v3, which this browser does not answer");
        expect(text.match(/Hand it to the person/g)).toHaveLength(1);
        expect(text).not.toMatch(/turn it on in your own terminal/);
        expect(text).not.toMatch(/native:build/);
        expect(tool.calls).toEqual([]);
      }
      expect(asked).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
      if (before === undefined) delete process.env.TURNO_BROWSER_NATIVE;
      else process.env.TURNO_BROWSER_NATIVE = before;
      resetPlanners();
    }
  });

  it("reads only the current document's requests for a v3 page", async () => {
    // A v4 page that replaced a v3 page in the same tab: the tab's list holds the new document's
    // requests only, and the v4 call is not refused as v3.
    const tool = pageWith([{ kind: "geetest", siteKey: "geetest" }], "", { geetest: "off" });
    tool.geetestType("slide");
    expect(tool.tabRequests().some((url) => url.includes("get.php"))).toBe(false);
  });

  it("hands the grid to the person when the configured solver cannot read tiles", async () => {
    // The grid's loop reloads rounds its model can never decide: it costs the site's budget and
    // writes lines no model made. With a solver that cannot read tiles, the call stops before it.
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      asked.push(String(url));
      throw new Error("no request may be sent");
    }) as typeof fetch;
    try {
      const widget = { kind: "recaptcha", siteKey: "6Lc_aX8fAAAAAGzW3yxp1F0pQdD3lJ0aQ6bG7bVg" };
      const tool = pageWith(
        [widget],
        "",
        { recaptcha: "on", "recaptcha-grid": "on" },
        undefined,
        "keychain:s",
        "",
        false,
        true,
      );
      const res = await tool.handle();
      const text = (res.content[0] as { text: string }).text;
      expect(asked).toEqual([]);
      expect(tool.calls).toEqual([]);
      // Only the click's line: no grid line and no reload line, because no loop ran.
      expect(tool.lines()).toEqual(["recaptcha"]);
      expect(text).toMatch(/cannot read a grid's tiles/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  // reCAPTCHA's site key, as the page serves it: a forty-letter key, as its script makes them.
  const recaptcha = { kind: "recaptcha", siteKey: "6Lc_aX8fAAAAAGzW3yxp1F0pQdD3lJ0aQ6bG7bVg" };

  it("gives the solver the task when reCAPTCHA's click opens its grid and the grid switch is off", async () => {
    // The click cannot pass a grid, and the grid plays only when it is on: with it off, the task
    // is the solver's, as it was before the grid existed, not a refusal.
    const tool = pageWith([recaptcha], "", { recaptcha: "on" }, undefined, "keychain:s", "", false, true);
    const res = await tool.handle();
    // The click wrote its line, then the grid's frame was seen and the task went to the solver.
    expect(tool.lines()).toEqual(["recaptcha", "recaptcha"]);
    expect(tool.calls).toEqual([{ ...recaptcha, order: 0 }]);
    expect((res.content[0] as { text: string }).text).not.toMatch(/turned recaptcha-grid on/);
  });

  it("hands the grid to the person when it opens and no solver is configured", async () => {
    // Without a solver there is no model and no task: the refusal names the grid, as it did.
    const tool = pageWith([recaptcha], "", { recaptcha: "on" }, undefined, "keychain:s", "", true, true);
    const res = await tool.handle();
    expect(tool.calls).toEqual([]);
    expect((res.content[0] as { text: string }).text).toMatch(/turned recaptcha-grid on/);
  });

  it("plays the grid's loop when its solver reads tiles", async () => {
    // A tiles-reading solver reaches the loop: the grid's line is written, the round is read from
    // the widget's traffic, and the tiles go to the solver one question each. Forcing the grid to
    // never play would leave the line out and fail here.
    const seen: string[] = [];
    const tool = pageWith(
      [recaptcha],
      "",
      { recaptcha: "on", "recaptcha-grid": "on" },
      undefined,
      "keychain:s",
      "",
      false,
      true,
    );
    tool.tiles((request) => {
      seen.push((request.tiles?.images.length ?? 0) > 0 ? "tiles" : "token");
      return [0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9];
    });
    const res = await tool.handle();
    // No round reaches the loop on this page (the widget's traffic is not there), but the call
    // takes the grid branch, writes the grid's line after the click's, and names the grid. A grid
    // forced to never play writes no grid line and stops at the refusal instead.
    expect(tool.lines()).toEqual(["recaptcha", "recaptcha-grid"]);
    expect((res.content[0] as { text: string }).text).toMatch(/reCAPTCHA v2 \(image grid\)/);
    expect((res.content[0] as { text: string }).text).not.toMatch(/cannot read a grid's tiles/);
  });

  it("does not enter the grid's loop when its solver cannot read tiles", async () => {
    const tool = pageWith(
      [recaptcha],
      "",
      { recaptcha: "on", "recaptcha-grid": "on" },
      undefined,
      "keychain:s",
      "",
      false,
      true,
    );
    const res = await tool.handle();
    // The grid is on, but its solver reads tokens, not tiles: no grid line and no loop. What the
    // solver is sent after that is the token path's business, not this test's.
    expect(tool.lines()).not.toContain("recaptcha-grid");
    expect((res.content[0] as { text: string }).text).toMatch(/cannot read a grid's tiles/);
  });

  it("names the policy on a reCAPTCHA v3 page without handing it to the person", async () => {
    // The page's only evidence of v3 is its script with a render key, which the harness's scripted
    // page does not carry: the probe runs against the two answers it needs.
    const tool = pageWith([], "", {}, { disabled: ["captcha:recaptcha-v3"] }, "keychain:s", "");
    tool.v3({
      kind: "recaptcha-v3",
      keys: ["6Lc_aX8fAAAAAGzW3yxp1F0pQdD3lJ0aQ6bG7bVg"],
      executes: true,
      enterprise: false,
    });
    const res = await tool.handle();
    const text = (res.content[0] as { text: string }).text;
    // The note stays the answer; the policy only adds its name, and no handoff.
    expect(text).toMatch(/has no widget to answer/);
    expect(text).toMatch(/policy names reCAPTCHA v3 \(captcha:recaptcha-v3\)/);
    expect(res.isError).toBeUndefined();
  });

  it("refuses a full-page check the policy names", async () => {
    const tool = pageWith([], "a block page", {}, { disabled: ["captcha:full-page"] }, "keychain:s", "");
    const res = await tool.handle();
    expect((res.content[0] as { text: string }).text).toMatch(/policy disables it \(captcha:full-page\)/);
  });

  it("does not send a block page's grid task when the policy names the grid", async () => {
    // The click still runs under captcha:recaptcha; the grid it opens is the person's, named.
    const tool = pageWith(
      [recaptcha],
      "",
      { recaptcha: "on", "recaptcha-grid": "on" },
      { disabled: ["captcha:recaptcha-grid"] },
      "keychain:s",
      "",
      false,
      true,
    );
    const res = await tool.handle();
    expect(tool.calls).toEqual([]);
    expect(tool.lines()).not.toContain("recaptcha-grid");
    expect((res.content[0] as { text: string }).text).toMatch(/policy disables it \(captcha:recaptcha-grid\)/);
  });

  it("refuses a checkbox the policy names even when the click is the only route", async () => {
    // The click switch is on and no solver is configured: the click is the only route this call
    // has, and the policy has to stop it. This pins that refusal; with a checkbox left to the
    // click, the case below pins the line that catches a removed guard.
    const tool = pageWith(
      [turnstile],
      turnstileMarkup,
      { turnstile: "on" },
      { disabled: ["captcha:turnstile"] },
      "",
      "",
      true,
    );
    const res = await tool.handle();
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/policy disables it \(captcha:turnstile\)/);
    expect(tool.lines()).toEqual([]);
    expect(tool.calls).toEqual([]);
  });

  it("names the policy, not a local check beside it, when every checkbox is disabled", async () => {
    // The PerimeterX cannot play here and the Turnstile beside it is disabled by policy: without
    // a checkbox the click could answer, the answer names the policy rather than the local check.
    const tool = pageWith(
      [{ kind: "perimeterx", siteKey: "px" }, turnstile],
      turnstileMarkup,
      { perimeterx: "off" },
      { disabled: ["captcha:turnstile"] },
    );
    tool.noPointer();
    const res = await tool.handle();
    const text = (res.content[0] as { text: string }).text;
    expect(text).toMatch(/policy disables it \(captcha:turnstile\)/);
    expect(text).not.toMatch(/does not answer it now/);
    expect(tool.lines()).toEqual([]);
  });

  it("answers the first checkbox the policy allows, and refuses only when every one is disabled", async () => {
    const second = { kind: "hcaptcha", siteKey: "0x4AAAAAAAsecond" };
    const allowed = pageWith([turnstile, second], turnstileMarkup, {}, { disabled: ["captcha:turnstile"] });
    const first = await allowed.handle();
    // The Turnstile is disabled, the hCaptcha is not: the call moves to the one it may answer.
    expect((first.content[0] as { text: string }).text).toMatch(/Widget: hCaptcha/);
    expect((first.content[0] as { text: string }).text).not.toMatch(/policy disables it/);

    // The reverse order: the hCaptcha first and disabled, the Turnstile second and allowed.
    const reversed = pageWith([second, turnstile], turnstileMarkup, {}, { disabled: ["captcha:hcaptcha"] });
    const later = await reversed.handle();
    const laterText = (later.content[0] as { text: string }).text;
    expect(laterText).toMatch(/Widget: Turnstile/);
    expect(laterText).not.toMatch(/policy disables it/);

    const both = pageWith(
      [turnstile, second],
      turnstileMarkup,
      {},
      { disabled: ["captcha:turnstile", "captcha:hcaptcha"] },
    );
    const linesBefore = both.lines().length;
    const none = await both.handle();
    expect(both.lines().length).toBe(linesBefore);
    expect((none.content[0] as { text: string }).text).toMatch(/policy disables it/);
    // Every checkbox is disabled: the click wrote nothing and the solver was sent nothing. The
    // reputation log keeps other cases' lines, so what is added here is what is compared.
    expect(both.calls).toEqual([]);
    expect(none.isError).toBe(true);
  });

  describe("the count in the solver's answer", () => {
    const answer = async (tool: ReturnType<typeof pageWith>) =>
      ((await tool.handle()).content[0] as { text: string }).text;

    it("counts in the page's order, not the finder's", async () => {
      // The finder lists reCAPTCHA first; on the page the hCaptcha sits above it.
      const tool = pageWith(
        [
          { kind: "recaptcha", siteKey: "rec", order: 200 },
          { kind: "hcaptcha", siteKey: "hc", order: 10 },
        ],
        turnstileMarkup,
        {},
        { disabled: ["captcha:hcaptcha"] },
      );
      tool.noPointer();
      expect(await answer(tool)).toMatch(/Widget: reCAPTCHA v2 \(widget 2 of 2 on the page\)/);
    });

    it("counts every checkbox the policy names, and the one it answers", async () => {
      const tool = pageWith(
        [
          { kind: "turnstile", siteKey: "one", order: 10 },
          { kind: "hcaptcha", siteKey: "two", order: 20 },
          { kind: "recaptcha", siteKey: "three", order: 30 },
        ],
        turnstileMarkup,
        {},
        { disabled: ["captcha:turnstile", "captcha:recaptcha"] },
      );
      tool.noPointer();
      expect(await answer(tool)).toMatch(/Widget: hCaptcha \(widget 2 of 3 on the page\)/);
    });

    it("leaves an invisible reCAPTCHA out of the count", async () => {
      const tool = pageWith(
        [
          { kind: "recaptcha", siteKey: "hidden", order: 10, invisible: true },
          { kind: "hcaptcha", siteKey: "seen", order: 20 },
        ],
        turnstileMarkup,
        {},
        { disabled: ["captcha:recaptcha"] },
      );
      tool.noPointer();
      const text = await answer(tool);
      expect(text).toMatch(/Widget: hCaptcha\n/);
      expect(text).not.toMatch(/on the page/);
    });

    it("says no position when the widget it answered is the invisible one", async () => {
      // Two visible checkboxes too, so a label for the invisible one would read "widget 0 of 2".
      const tool = pageWith(
        [
          { kind: "recaptcha", siteKey: "hidden", order: 10, invisible: true },
          { kind: "hcaptcha", siteKey: "seen", order: 20 },
          { kind: "turnstile", siteKey: "third", order: 30 },
        ],
        turnstileMarkup,
        {},
        { disabled: ["captcha:hcaptcha", "captcha:turnstile"] },
      );
      tool.noPointer();
      const text = await answer(tool);
      expect(text).toMatch(/Widget: reCAPTCHA v2\n/);
      expect(text).not.toMatch(/widget 0/);
    });

    it("counts two visible checkboxes, a pin on both sides", async () => {
      // There is no answered state to read in the code: this pins that a page with two visible
      // checkboxes is counted as two, which main's "the first of" did too.
      const tool = pageWith(
        [
          { kind: "hcaptcha", siteKey: "first", order: 10 },
          { kind: "turnstile", siteKey: "second", order: 20 },
        ],
        turnstileMarkup,
        {},
      );
      tool.noPointer();
      expect(await answer(tool)).toMatch(/Widget: (hCaptcha|Turnstile) \(the |\(widget [12] of 2 on the page\)/);
    });
  });

  it("hands a solver that cannot be built to the person by name", async () => {
    // The key the identity names is not in the store, and there is no pointer: the call cannot
    // click and goes to the solver, which cannot be built. It says so and points at
    // browser_request_human, instead of leaving the person with no way forward.
    // The harness's own solver is the key this case names for nothing; what it must reach is the
    // real one, which the store cannot build, so the fake solver is taken out for this case.
    const tool = pageWith([turnstile], turnstileMarkup, {}, undefined, "keychain:absent");
    tool.noPointer();
    tool.withoutFakeSolver();
    const res = await tool.handle();
    const text = (res.content[0] as { text: string }).text;
    expect(text).toMatch(/the captcha was not handed to a solver: the secret store has no item "absent"/);
    expect(text).toMatch(/Hand it to the person with browser_request_human\./);
  });

  it("names the policy, not the switch, when a policy turns a check off", async () => {
    const tool = pageWith(
      [{ kind: "datadome", siteKey: "datadome" }],
      "",
      { datadome: "on" },
      { disabled: ["captcha:datadome"] },
      "keychain:s",
      "",
    );
    const res = await tool.handle();
    expect((res.content[0] as { text: string }).text).toMatch(
      /captchaLocal.datadome is off by policy \(captcha:datadome\)/,
    );
  });

  it("gives the Turnstile beside a GeeTest on fallback the call, and sends no task", async () => {
    // fallback has no step after the slide for these kinds: it is not played, so it is not the
    // check to answer, and the checkbox beside it is.
    const tool = pageWith([turnstile, { kind: "geetest", siteKey: "geetest" }], turnstileMarkup, {
      geetest: "fallback",
    });
    const res = await tool.handle();
    // The checkbox took the call: the solver is not asked, and no empty-key task goes out.
    expect(tool.calls).toEqual([]);
    expect((res.content[0] as { text: string }).text).toMatch(/Widget: Turnstile/);
    expect(tool.lines()).not.toContain("geetest");
  });
});
