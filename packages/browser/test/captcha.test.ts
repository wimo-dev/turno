import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WIDGETS, resolveCaptchaSource, solveCaptchaTool, taskApiSolver } from "../src/captcha.js";
import { Redactor, VaultGuard } from "../src/redact.js";
import { readChallenges, readSolves, recordChallenge, recordSolve, reputationReport } from "../src/reputation.js";
import { addIdentity } from "../src/identities.js";
import { writeIdentitySettings } from "../src/settings.js";
import { resetPlanners } from "../src/native-core.js";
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
    widgets: { kind: string; siteKey: string }[],
    markup: string,
    captchaLocal: CaptchaLocalSettings,
    policy?: { disabled: string[] },
    // The solver's contract; with no key it can read, the call has no solver to fall back to.
    key = "keychain:s",
    // What the page's own challenge read sees: the click's marker test is not this test's subject.
    challenge = '<div id="px-captcha"></div>',
    // The solver from the environment, as a person without a captcha group in identity.json
    // would set it: GeeTest resolves only the environment when a group exists.
    envSolver = false,
  ) {
    const calls: { kind: string; siteKey: string }[] = [];
    const cloudflare: string[] = [];
    const page = {
      url: () => "https://shop.example.com/cart",
      evaluate: async (script: unknown) => {
        const source = String(script);
        // The interstitial's own read comes first: its script also names a Turnstile selector,
        // and this page carries no Cloudflare check, so it answers undefined and the list of
        // these calls is what the test below looks at.
        if (source.includes("_cf_chl_opt")) {
          cloudflare.push(source);
          return undefined;
        }
        if (source.includes("data-sitekey")) return widgets;
        if (source.includes("getBoundingClientRect")) return { x: 10, y: 10, width: 20, height: 20 };
        // The field reader's own answer, written as that function writes it: no wait runs, because
        // the click's token is what the reader finds. Inside one call the click comes first.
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
        ...(envSolver ? {} : { captcha: { provider: "task-api", endpoint: "https://s.example.com", key } }),
      },
      sb.env,
    );
    return {
      calls,
      cloudflare,
      lines: () => readSolves("shop", sb.env).map((s) => s.widget),
      handle: () =>
        solveCaptchaTool().handle(
          {
            config: {} as McpConfig,
            clientInfo: { cwd: "/", clientName: "t" },
            stock: {
              currentPage: () => page,
              tabRequests: async () => [],
              frames: () => [],
            } as unknown as StockAccess,
            vault: {
              identity: { id: "shop", env: sb.env },
              redactor: new Redactor(),
              guard: new VaultGuard(),
              ...(policy ? { policy: policy as never } : {}),
              captchaClick: true,
              // A click that finds the box and leaves the page as it was: no token follows it.
              // A click whose locators find nothing: the test is about which widget gets the call.
              input: { clickIn: async () => undefined },
              // The solver's key, from memory: no test here reaches the secret store.
              store: { get: async () => KEY },
            },
            providers: {
              solver: {
                label: "f",
                provider: "f",
                solve: async (request: { widget: { kind: string; siteKey: string } }) => {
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

  it("does not wait out an interstitial check a policy turns off", async () => {
    // The policy turns the wait off, so the call never asks the page whether it carries
    // Cloudflare's check: on the page that carries one, that read is what starts the wait.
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
  });

  it("names the native addon, and how to build it, when GeeTest is held back for it", async () => {
    // The GeeTest branch needs the addon that reads the slide's outline: its refusal says so and
    // points at the command. The lane is told the addon is off, so the case checks the same thing
    // wherever it runs, loaded or not.
    const before = process.env.TURNO_BROWSER_NATIVE;
    process.env.TURNO_BROWSER_NATIVE = "off";
    resetPlanners();
    try {
      const tool = pageWith([{ kind: "geetest", siteKey: "geetest" }], "", { geetest: "on" });
      const res = await tool.handle();
      const text = (res.content[0] as { text: string }).text;
      expect(tool.lines()).not.toContain("geetest");
      expect(text).toMatch(/a geetest check is on the page/);
      expect(text).toMatch(/its outline needs the native addon \(pnpm native:build\)/);
    } finally {
      if (before === undefined) delete process.env.TURNO_BROWSER_NATIVE;
      else process.env.TURNO_BROWSER_NATIVE = before;
      resetPlanners();
    }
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
    expect((res.content[0] as { text: string }).text).toMatch(/captchaLocal.datadome is off by policy/);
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
