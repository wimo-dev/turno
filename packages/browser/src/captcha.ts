import type { Page } from "patchright-core";
import { secretStore } from "turno-core/secrets";
import {
  type CaptchaLocalKind,
  type CaptchaLocalSettings,
  captchaLocalAllowed,
  captchaLocalModes,
  featureKind,
} from "./captcha-local.js";
import { placeable } from "./captcha-core/token.js";
import { solveDatadome } from "./datadome.js";
import { isGeetestV3, solveGeetest } from "./geetest.js";
import { classifyChallenge } from "./detectors.js";
import { siteKey } from "./health.js";
import type { HumanInput } from "./human-input.js";
import { readCloudflareCheck, waitInterstitial } from "./interstitial.js";
import { readPerimeterxButton, solvePerimeterx } from "./perimeterx.js";
import { type GridScreen, solveGrid } from "./recaptcha-grid.js";
import { readRecaptchaV3, recaptchaV3Note } from "./recaptcha-v3.js";
import { type CaptchaSettings, allowedEndpoint, captchaTimeoutMs } from "./opt-in-settings.js";
import {
  type AddonOutline,
  addonOutline,
  outlineReason,
  plannerSource,
  recaptchaTokenParts,
  turnstileTokenParts,
} from "./native-core.js";
import { readLoggedSites, readSolves, recordSolve } from "./reputation.js";
import { readIdentitySettings } from "./settings.js";
import type { TurnoTool } from "./tools.js";
import { type ToolResult, type ToolSchema, upstream } from "./upstream.js";
import { names } from "./names.js";

/**
 * Captcha solving, on when a solver key is configured (identity.json `captcha`, its key in the
 * secret store, or `CAPTCHA_ENV` in the environment) and otherwise left to a person
 * (`browser_request_human`). `browser_solve_captcha` finds a
 * captcha widget on the current tab, sends its kind, site key and the page URL to the solver
 * service the person configured, and puts the token it returns into the page's response field
 * (and the widget's callback, when it names one). The agent then submits the form itself.
 *
 * What it is and is not:
 *
 * - The solver is a third party: it sees the page URL and the widget, and usually loads the
 *   page on its own machines to answer. Its key comes from the secret store through a
 *   `keychain:` reference, joins the redactor, and never appears in a tool argument or result.
 * - It answers only the widgets that hand back a token (`WIDGETS`). A full-page "checking your
 *   browser" interstitial, a "verify it's you" prompt or a block page is left to the person.
 * - Every attempt, solved or not, is one line in the identity's reputation log (`reputation.ts`)
 *   with the host name, the widget kind and the provider: never the token or the key.
 * - Many sites' terms forbid solving their captchas by machine; the docs say so and say it is
 *   meant for accounts the person is authorized to use.
 * - Under the identity's consent (`consent.ts`) it is listed without a key too, and first clicks a
 *   Turnstile or hCaptcha checkbox, or Friendly Captcha's start button, itself (`localClick`),
 *   with no third party involved.
 */

/** The widgets a token answers, with the task type of the task protocol and where the token goes. */
export const WIDGETS = {
  recaptcha: { task: "RecaptchaV2TaskProxyless", fields: ["g-recaptcha-response"], label: "reCAPTCHA v2" },
  hcaptcha: {
    task: "HCaptchaTaskProxyless",
    fields: ["h-captcha-response", "g-recaptcha-response"],
    label: "hCaptcha",
  },
  turnstile: { task: "TurnstileTaskProxyless", fields: ["cf-turnstile-response"], label: "Turnstile" },
  // Its first release names the field frc-captcha-solution, its second frc-captcha-response.
  friendlycaptcha: {
    task: "FriendlyCaptchaTaskProxyless",
    fields: ["frc-captcha-solution", "frc-captcha-response"],
    label: "Friendly Captcha",
  },
  // GeeTest v4 answers with its own fields; its slide is answered by a drag here first.
  geetest: {
    task: "GeeTestTaskProxyLess",
    fields: ["geetest_challenge", "geetest_validate", "geetest_seccode"],
    label: "GeeTest v4",
  },
  // The hCaptcha inside Imperva's frame is the same widget: one task, one pair of fields.
  imperva: {
    task: "HCaptchaTaskProxyless",
    fields: ["h-captcha-response", "g-recaptcha-response"],
    label: "Imperva hCaptcha",
  },
  // No task service answers these through this browser: their slide and hold are played here, or
  // the person answers them. They are listed so the widget finder can name them.
  datadome: { task: "", fields: [], label: "DataDome (slider)" },
  perimeterx: { task: "", fields: [], label: "PerimeterX (press and hold)" },
} as const;

type WidgetKind = keyof typeof WIDGETS;

/**
 * A solver for the task protocol named by the environment, for identities whose identity.json
 * has no `captcha` group: the service's address and its account key.
 */
const CAPTCHA_ENV = {
  endpoint: "TURNO_BROWSER_CAPTCHA_ENDPOINT",
  key: "TURNO_BROWSER_CAPTCHA_KEY",
} as const;

/** Where an identity's solver key comes from, or why there is none. */
export type CaptchaSource =
  | { kind: "identity"; settings: CaptchaSettings }
  | { kind: "env"; settings: CaptchaSettings; key: string }
  | { kind: "none"; reason: string };

/**
 * The solver of an identity: its identity.json group (the key a `keychain:` reference into the
 * secret store) first, else the environment's endpoint and key. `false` (or no key at all) leaves
 * captchas to the person.
 */
export function resolveCaptchaSource(
  captcha: CaptchaSettings | false | undefined,
  env: NodeJS.ProcessEnv,
): CaptchaSource {
  if (captcha === false) return { kind: "none", reason: "identity.json turns captcha solving off" };
  if (captcha) return { kind: "identity", settings: captcha };
  const endpoint = env[CAPTCHA_ENV.endpoint]?.trim();
  const key = env[CAPTCHA_ENV.key]?.trim();
  if (!endpoint || !key)
    return {
      kind: "none",
      reason: `no solver key: identity.json has no captcha group and ${CAPTCHA_ENV.endpoint} with ${CAPTCHA_ENV.key} are not both set`,
    };
  if (!allowedEndpoint(endpoint))
    return {
      kind: "none",
      reason: `${CAPTCHA_ENV.endpoint} must be an https:// URL (or http:// on this machine) without a user or password`,
    };
  return {
    kind: "env",
    settings: { provider: "task-api", endpoint, key: `env:${CAPTCHA_ENV.key}` },
    key,
  };
}

/** The captcha solver key the environment holds, for the defaults (`defaults.ts`), or why there is none. */
export function captchaKeyOf(env: NodeJS.ProcessEnv): { solver: string } | { missing: string } {
  const key = resolveCaptchaSource(undefined, env);
  return key.kind === "none" ? { missing: key.reason } : { solver: captchaSourceLabel(key) };
}

/** Where the key came from, for results, `show` and `doctor`. */
export function captchaSourceLabel(source: Exclude<CaptchaSource, { kind: "none" }>): string {
  const host = new URL(source.settings.endpoint).host;
  return source.kind === "env"
    ? `task-api at ${host}, key from ${CAPTCHA_ENV.key} in the environment`
    : `${source.settings.provider} at ${host}, key from identity.json (${source.settings.key})`;
}

/** A widget found on a page. The site key is public: it is in the page's markup. */
export interface CaptchaWidget {
  kind: WidgetKind;
  siteKey: string;
  /** reCAPTCHA's invisible mode. */
  invisible?: boolean;
  /** Where the widget sits on the page, top to bottom; a number past every place without one. */
  order?: number;
  /** The global function the widget calls with the token (`data-callback`), when it names one. */
  callback?: string;
}

interface SolveRequest {
  widget: CaptchaWidget;
  pageUrl: string;
  signal?: AbortSignal;
  /**
   * reCAPTCHA's image grid, one round at a time: the tiles as base64 and the round's prompt. A
   * solver that reads tiles answers one score per tile; one that cannot says so, and the grid
   * goes to the person rather than the service getting a task it cannot answer.
   */
  tiles?: { images: readonly string[]; prompt: string };
}

/** A solver service, behind one method. */
export interface CaptchaSolver {
  /** How the result names it: "task-api at solver.example.com". */
  readonly label: string;
  /** The provider id for the reputation log. */
  readonly provider: string;
  /** Whether this solver reads a grid's tiles, as `classifyTiles` asks it to. */
  readonly tiles?: boolean;
  solve(request: SolveRequest): Promise<SolvedCaptcha>;
}

/**
 * What a solver answers: one token for the widget's response field, or the parts its own script
 * would have written (`parts`), in which case `token` is the value the caller reports.
 */
interface SolvedCaptcha {
  token: string;
  parts?: { name: string; value: string }[];
}

class SolverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolverError";
  }
}

type Fetch = typeof fetch;

/** For the tests that pin what a solver is asked for a grid; not part of the package's surface. */
export const classifyTilesForTest = classifyTiles;

/**
 * One tile grid's probabilities from the configured solver: each tile goes in as a question (its
 * image and the prompt's label) and its distance from `yes` comes back as a probability. A solver
 * that does not answer one value per tile leaves the grid undecided.
 */
async function classifyTiles(
  solver: CaptchaSolver,
  tiles: readonly Uint8Array[],
  prompt: string,
): Promise<readonly number[]> {
  // A solver that does not read tiles is not asked, and the caller does not reach the loop: a
  // solver service reads a widget's token, not a question per tile.
  if (solver.tiles !== true) return [];
  const images = tiles.map((t) => Buffer.from(t).toString("base64"));
  const answer = await solver
    .solve({
      widget: { kind: "recaptcha", siteKey: "" },
      pageUrl: "recaptcha-grid",
      tiles: { images, prompt },
    })
    .catch(() => undefined);
  if (!answer) return [];
  const scores = (answer as unknown as { scores?: unknown }).scores;
  if (!Array.isArray(scores) || scores.length !== tiles.length) return [];
  return scores.map((v) => (typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5));
}

/**
 * The task protocol many solver services share: `POST <endpoint>/createTask` with the account
 * key and a task, then `POST <endpoint>/getTaskResult` until the task is ready. Errors come back
 * as `errorId` with `errorCode` and `errorDescription`.
 */
export function taskApiSolver(options: {
  endpoint: string;
  key: string;
  fetch?: Fetch;
  /** Waits between polls (ms); the last one repeats. Default: 1 s, 2 s, then every 3 s. */
  polls?: readonly number[];
}): CaptchaSolver {
  const base = options.endpoint.replace(/\/+$/, "");
  const host = new URL(options.endpoint).host;
  const doFetch = options.fetch ?? fetch;
  const polls = options.polls?.length ? options.polls : [1_000, 2_000, 3_000];
  const post = async (path: string, body: Record<string, unknown>, signal?: AbortSignal) => {
    let res: Response;
    try {
      res = await doFetch(`${base}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientKey: options.key, ...body }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw new SolverError("the solver did not answer in time");
      throw new SolverError(`cannot reach ${host}: ${(error as Error).message}`);
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new SolverError(`${host} answered ${res.status}`);
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new SolverError(`${host} did not answer with JSON`);
    }
    if (json.errorId !== undefined && json.errorId !== 0) {
      const code = typeof json.errorCode === "string" ? json.errorCode : `error ${String(json.errorId)}`;
      const why = typeof json.errorDescription === "string" ? `: ${json.errorDescription.slice(0, 200)}` : "";
      throw new SolverError(`${host} refused the task (${code}${why})`);
    }
    return json;
  };
  return {
    label: `task-api at ${host}`,
    provider: "task-api",
    tiles: false,
    async solve({ widget, pageUrl, signal }) {
      const created = await post(
        "createTask",
        {
          task: {
            type: WIDGETS[widget.kind].task,
            websiteURL: pageUrl,
            websiteKey: widget.siteKey,
            ...(widget.invisible ? { isInvisible: true } : {}),
          },
        },
        signal,
      );
      const taskId = created.taskId;
      if (typeof taskId !== "string" && typeof taskId !== "number") throw new SolverError(`${host} gave no task id`);
      for (let i = 0; ; i++) {
        const wait = polls[Math.min(i, polls.length - 1)]!;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new SolverError("the solver did not answer in time"));
            return;
          }
          const t = setTimeout(resolve, wait);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new SolverError("the solver did not answer in time"));
            },
            { once: true },
          );
        });
        const result = await post("getTaskResult", { taskId }, signal);
        if (result.status === "processing") continue;
        const solution = result.solution as
          | {
              gRecaptchaResponse?: unknown;
              token?: unknown;
              recaptchaToken?: unknown;
              rresp?: unknown;
              action?: unknown;
            }
          | undefined;
        const token = solution?.gRecaptchaResponse ?? solution?.token;
        if (result.status === "ready" && typeof token === "string" && token) {
          // Some services answer a reCAPTCHA with the parts its script writes instead of one token.
          const recaptchaToken = solution?.recaptchaToken;
          const rresp = solution?.rresp;
          if (typeof recaptchaToken === "string" && recaptchaToken && typeof rresp === "string" && rresp) {
            return { token, parts: recaptchaTokenParts(recaptchaToken, rresp) };
          }
          return { token };
        }
        throw new SolverError(`${host} answered without a token`);
      }
    },
  };
}

/** The widgets a page declares or draws, main document only: read here for the count and the tool. */
export async function findWidgets(page: Page): Promise<CaptchaWidget[]> {
  return await page
    .evaluate(() => {
      // A widget's place on the page: the top of its declaring element, or of its frame when only
      // the frame declares it, so widgets sort the way the page shows them. A hidden element has
      // no box to read, and goes after every one that has.
      const place = (el: Element | undefined): number => {
        if (el === undefined) return Number.MAX_SAFE_INTEGER;
        // No box of its own, or none to show (a hidden ancestor, a collapsed frame), is no place.
        const shown = el.getClientRects().length > 0 && el.checkVisibility({ visibilityProperty: true });
        return shown ? el.getBoundingClientRect().top + window.scrollY : Number.MAX_SAFE_INTEGER;
      };
      const found: {
        kind: string;
        siteKey: string;
        invisible?: boolean;
        callback?: string;
        order?: number;
        /** The declaring element, kept to pair its frame with it and to read its place. */
        el?: Element;
      }[] = [];
      const declared: [string, string][] = [
        ["recaptcha", ".g-recaptcha[data-sitekey]"],
        ["hcaptcha", ".h-captcha[data-sitekey]"],
        ["turnstile", ".cf-turnstile[data-sitekey]"],
        ["friendlycaptcha", ".frc-captcha[data-sitekey]"],
      ];
      for (const [kind, selector] of declared) {
        for (const el of Array.from(document.querySelectorAll(selector))) {
          const siteKey = el.getAttribute("data-sitekey") ?? "";
          const callback = el.getAttribute("data-callback") ?? undefined;
          found.push({
            kind,
            siteKey,
            ...(el.getAttribute("data-size") === "invisible" ? { invisible: true } : {}),
            ...(callback ? { callback } : {}),
            order: place(el),
            el,
          });
        }
      }
      // A widget rendered from script has no declaring element: its frame's URL carries the key.
      // hCaptcha names its frames: the checkbox's carries `frame=checkbox` and the challenge's
      // `frame=challenge`, whether the page declares the widget or draws it from script, and the
      // challenge frame is part of the widget, never a widget of its own.
      const isChallenge = (url: URL): boolean => /(^#|&)frame=challenge(&|$)/.test(url.hash);
      for (const frame of Array.from(document.querySelectorAll("iframe[src]"))) {
        let url: URL;
        try {
          url = new URL((frame as HTMLIFrameElement).src);
        } catch {
          continue;
        }
        const add = (kind: string, siteKey: string | null | undefined, invisible?: boolean) => {
          // A frame is a widget of its own unless its kind and key were found already: the rule
          // main had, so a declaring element and its frame count once, and so does a challenge
          // frame main had no name for (see `isChallenge` above).
          if (siteKey && !found.some((f) => f.kind === kind && f.siteKey === siteKey))
            found.push({ kind, siteKey, ...(invisible ? { invisible } : {}), order: place(frame) });
        };
        if (/\/recaptcha\/(api2|enterprise)\/anchor/.test(url.pathname))
          add("recaptcha", url.searchParams.get("k"), url.searchParams.get("size") === "invisible");
        else if (/hcaptcha/.test(url.hostname) && !isChallenge(url))
          add("hcaptcha", url.searchParams.get("sitekey") ?? new URLSearchParams(url.hash.slice(1)).get("sitekey"));
        else if (url.hostname === "challenges.cloudflare.com")
          add("turnstile", /\/(0x[0-9A-Za-z_-]{10,})\//.exec(url.pathname)?.[1]);
        else if (/gt4\.js/.test(url.pathname)) {
          // GeeTest v4 asks for its own challenge; the page's widget carries no site key of its own.
          add("geetest", new URLSearchParams(location.search).get("gt") ?? "geetest");
        }
      }
      // A GeeTest widget names itself by its class alone.
      const geetest = document.querySelector(".geetest_btn_click, .geetest_holder");
      if (!found.some((f) => f.kind === "geetest") && geetest) {
        found.push({ kind: "geetest", siteKey: "geetest", order: place(geetest) });
      }
      // The DataDome slide and the PerimeterX hold carry no key either: the challenge's own frame
      // and the widget's element name them.
      const datadome = document.querySelector("iframe[src*='captcha-delivery.com/captcha/']");
      if (datadome) {
        found.push({ kind: "datadome", siteKey: "datadome", order: place(datadome) });
      }
      const perimeterx = document.getElementById("px-captcha");
      if (perimeterx) {
        found.push({ kind: "perimeterx", siteKey: "perimeterx", order: place(perimeterx) });
      }
      return found.filter((f) => f.siteKey).map(({ el: _, ...rest }) => rest);
    })
    .then((list) => list as CaptchaWidget[])
    .catch(() => []);
}

/**
 * The checks this browser answers with its own input (its pointer or a drag), never a solver's
 * task: DataDome's slider, PerimeterX's hold and GeeTest's slide. A widget of one of these sits
 * in front of a generic checkbox only while it is a switch the person turned on; switched off, it
 * is the checkbox the call answers, as it was before these kinds existed.
 */
const LOCAL_KINDS = ["datadome", "perimeterx", "geetest"] as const;

/**
 * Where a widget's checkbox is: its frame in the page (none: the page itself), the box, what shows
 * image puzzles, and how long its token may take.
 */
const CHECKBOXES: Partial<
  Record<WidgetKind, { frame?: string; box: string; images?: string; waitMs?: number; local: CaptchaLocalKind }>
> = {
  turnstile: {
    frame: '.cf-turnstile iframe, iframe[src*="challenges.cloudflare.com"]',
    box: "input, label",
    local: "turnstile",
  },
  hcaptcha: {
    frame: 'iframe[src*="frame=checkbox"]',
    box: "#checkbox",
    images: 'iframe[src*="frame=challenge"]',
    local: "hcaptcha",
  },
  // The anchor's checkbox; once it is answered, a visible challenge frame is the image grid.
  recaptcha: {
    frame: 'iframe[title="reCAPTCHA"]',
    box: "#recaptcha-anchor",
    images: 'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]',
    local: "recaptcha",
  },
  // The first release's start button; its work (a proof of work) can take a slow machine a while.
  friendlycaptcha: { box: ".frc-captcha .frc-button", waitMs: 30_000, local: "friendlycaptcha" },
};
const LOCAL_CLICK = "local-click";

/** Writes the line of an action the browser is about to take itself; a refusal when it cannot. */
function logLocalLine(
  identity: { id: string; env: NodeJS.ProcessEnv },
  host: string,
  widget: string,
  action: string,
): true | string {
  // The log keeps the widget and the provider; the action (drag, hold) is named in the result.
  void action;
  try {
    recordSolve(identity.id, identity.env, { site: host, widget, provider: LOCAL_CLICK, ok: false });
    return true;
  } catch (error) {
    return `no local answer: the reputation log, which records it before it happens, cannot be written (${(error as Error).message})`;
  }
}

/** The result of an action the browser took itself, with the line it already wrote. */
function localOutcome(
  id: string,
  label: string,
  action: string,
  state: "passed" | "failed" | "unchanged" | "asked-again",
): ToolResult {
  const text = [
    "### Captcha",
    `Widget: ${label}`,
    state === "passed"
      ? `The page's own check went away after the ${action}, played with this browser's pointer (consent). Logged in the reputation log of "${id}".`
      : state === "failed"
        ? `The ${action} did not pass: the widget is still there. Try again, or hand it to the person with browser_request_human.`
        : state === "unchanged"
          ? `The ${action} did not start: the widget's parts were not on the page when it was read. Hand it to the person with browser_request_human.`
          : `The ${action} ended without the page's check going away. Hand it to the person with browser_request_human.`,
    ...(state === "passed" ? ["Next: continue with the step the person asked for."] : []),
  ].join("\n");
  return { content: [{ type: "text", text }], ...(state === "passed" ? {} : { isError: true }) };
}
const CLICKS_PER_SITE = 2;
const CLICK_WINDOW_MS = 30 * 60_000;
/** How long a clicked checkbox has to put its token in the page, unless its kind says otherwise. */
const CLICK_WAIT_MS = 15_000;
/**
 * The names of the widget's response fields: its kind's, and a Friendly Captcha widget's own
 * (data-solution-field-name in the first release, data-form-field-name in the second).
 */
async function fieldNames(page: Page, widget: CaptchaWidget): Promise<string[]> {
  const own =
    widget.kind !== "friendlycaptcha"
      ? []
      : await page
          .evaluate(() =>
            Array.from(document.querySelectorAll<HTMLElement>(".frc-captcha"))
              .flatMap((b) => [b.dataset.solutionFieldName, b.dataset.formFieldName])
              .filter((n): n is string => Boolean(n)),
          )
          .catch(() => []);
  return [...new Set([...WIDGETS[widget.kind].fields, ...own])];
}

/** What the fields hold: a token, Friendly Captcha's marker of work under way, or neither. */
function fieldState(page: Page, names: string[]): Promise<"token" | "working" | "none"> {
  return page
    .evaluate((names) => {
      const values = names.flatMap((n) =>
        Array.from(document.getElementsByName(n), (f) => (f as HTMLInputElement).value),
      );
      // A value starting with "." is a widget's marker until its token (Friendly Captcha's ".UNSTARTED").
      if (values.some((v) => /^[^.]/.test(v))) return "token" as const;
      return values.some((v) => v === ".FETCHING" || v === ".UNFINISHED") ? ("working" as const) : ("none" as const);
    }, names)
    .catch(() => "none" as const);
}

/** A result that says what the widget did without a click. */
function unclicked(widget: CaptchaWidget, text: string): ToolResult {
  return {
    content: [{ type: "text", text: ["### Captcha", `Widget: ${WIDGETS[widget.kind].label}`, text].join("\n") }],
  };
}

/** The result when the widget has its token or is at work on its own: no click then. */
function onItsOwn(widget: CaptchaWidget, state: "token" | "working" | "none"): ToolResult | undefined {
  if (state === "token")
    return unclicked(widget, "The widget has its token already; no click was made.\nNext: submit the form now.");
  if (state === "working")
    return unclicked(
      widget,
      "The widget is at work on its own (it starts when the form gets focus); no click was made. Call browser_solve_captcha again in a few seconds.",
    );
  return undefined;
}

/** The checkboxes clicked, per page: a document's time origin, the widget kind and its site key. */
const clicked = new WeakMap<Page, Set<string>>();

/**
 * Clicks the widget's checkbox (`HumanInput.clickIn`) and waits for its token: a result, or why it
 * did not click. One click per widget and load, `CLICKS_PER_SITE` per `siteKey` in the window, from
 * the reputation log: its line (`ok: false`, a token adds `ok: true`) goes in before the click.
 */
async function localClick(
  page: Page,
  widget: CaptchaWidget,
  input: HumanInput,
  identity: { id: string; env: NodeJS.ProcessEnv },
  solver: boolean,
  local: CaptchaLocalSettings | undefined,
  consent: boolean,
  // What the identity's policy disables: a kind it disables is neither clicked nor solved.
  disabled: readonly string[] = [],
): Promise<LocalOutcome> {
  const where = CHECKBOXES[widget.kind];
  if (!where) return `${WIDGETS[widget.kind].label} has no checkbox this browser clicks`;
  // The policy is read here as well as in the tool, which refuses a kind it disables before the
  // click: this is the second line, so a caller that skips that refusal still cannot click it.
  const modes = captchaLocalModes(local, disabled);
  if (disabled.some((f) => f === `captcha:${where.local}` || featureKind(f) === where.local))
    return `this browser does not answer ${WIDGETS[widget.kind].label} now (captcha:${where.local} is in the policy's disabled list)`;
  if (!captchaLocalAllowed(modes, where.local, consent, solver))
    return `this browser does not answer ${WIDGETS[widget.kind].label} now (captchaLocal.${where.local} is ${modes[where.local] === "fallback" && !solver ? "held for after the solver" : modes[where.local]}${consent ? "" : ", and consent is not full"})`;
  // A block or a locked account refuses the browser whatever the widget says. A site that says it
  // is down does not: the click answers the widget found on it.
  const found = classifyChallenge(await page.content().catch(() => ""));
  if (found?.kind === "block" || found?.kind === "locked") return `a click does not answer a ${found.kind} page`;
  const names = await fieldNames(page, widget);
  // Friendly Captcha may start on the form's focus, or have finished on its own: no click then.
  const friendly = widget.kind === "friendlycaptcha";
  const own = onItsOwn(widget, friendly ? await fieldState(page, names) : "none");
  if (own) return own;
  // The second release's button is in a frame its API serves, not read yet.
  if (friendly && (await page.locator(".frc-captcha iframe").count()) > 0)
    return "Friendly Captcha's second release keeps its button in a frame this browser does not click yet";
  const host = new URL(page.url()).hostname;
  const site = siteKey(host);
  const load = await page.evaluate(() => performance.timeOrigin).catch(() => 0);
  const key = `${load} ${widget.kind} ${widget.siteKey}`;
  const frame = where.frame ? page.locator(where.frame).first() : undefined;
  const frameBox = frame ? await frame.boundingBox({ timeout: 5_000 }).catch(() => null) : undefined;
  const inside = (frame ? frame.contentFrame() : page).locator(where.box).first();
  let box = frameBox !== null ? await inside.boundingBox({ timeout: 5_000 }).catch(() => null) : null;
  // Turnstile draws its checkbox at the left of its frame, 30 px in.
  if (!box && frameBox && widget.kind === "turnstile")
    box = { x: frameBox.x + 18, y: frameBox.y + frameBox.height / 2 - 12, width: 24, height: 24 };
  if (!box) return "its checkbox did not show";
  // It may have started on its own while its button showed: read it again.
  const late = onItsOwn(widget, friendly ? await fieldState(page, names) : "none");
  if (late) return late;
  // From here to the click, nothing awaits.
  const done = clicked.get(page) ?? new Set<string>();
  clicked.set(page, done);
  if (done.has(key)) return "its checkbox was clicked once on this page load already";
  // A log that cannot be read, or has a line no site can be read from, could hide a click: none then.
  if (!readLoggedSites(identity.id, identity.env))
    return fail(
      "no checkbox click: the reputation log, which counts the clicks, cannot be read, or has a line no site can be read from",
    );
  const since = Date.now() - CLICK_WINDOW_MS;
  const recent = readSolves(identity.id, identity.env).filter(
    (s) => s.provider === LOCAL_CLICK && !s.ok && siteKey(s.site) === site && Date.parse(s.ts) > since,
  );
  if (recent.length >= CLICKS_PER_SITE) {
    const minutes = Math.ceil((Date.parse(recent[0]!.ts) - since) / 60_000);
    return `${CLICKS_PER_SITE} checkbox clicks on ${site} in 30 minutes already; the next in ${minutes} min`;
  }
  const line = { site: host, widget: widget.kind, provider: LOCAL_CLICK };
  try {
    recordSolve(identity.id, identity.env, { ...line, ok: false });
  } catch (error) {
    return fail(
      `no checkbox click: the reputation log, which counts the clicks, cannot be written (${(error as Error).message})`,
    );
  }
  done.add(key);
  await input.clickIn(page, box);
  const waitMs = where.waitMs ?? CLICK_WAIT_MS;
  let outcome = "none";
  for (const end = Date.now() + waitMs; outcome === "none" && Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 250));
    const images = where.images
      ? await page
          .evaluate((s) => Boolean(document.querySelector(s)?.getBoundingClientRect().height), where.images)
          .catch(() => false)
      : false;
    outcome = images ? "images" : (await fieldState(page, names)) === "token" ? "token" : "none";
  }
  const ok = outcome === "token";
  // A token line that cannot be written fails the call: the click's own line is in already.
  if (ok) recordSolve(identity.id, identity.env, { ...line, ok });
  // A grid that follows the checkbox is the grid solver's turn, not this click's failure.
  if (outcome === "images" && widget.kind === "recaptcha") return { images: true as const, widget };
  const why = outcome === "images" ? "the widget asked for image puzzles" : `no token came within ${waitMs / 1000} s`;
  const next = solver ? "Call browser_solve_captcha again for the configured solver, or hand it" : "Hand it";
  const text = [
    "### Captcha",
    `Widget: ${WIDGETS[widget.kind].label}`,
    `Clicked ${friendly ? "its start button" : "its checkbox"} with this browser's own input (consent); no solver was asked. Logged in the reputation log of "${identity.id}".`,
    ok
      ? "The widget put its token into the page.\nNext: submit the form now."
      : `Not passed: ${why}. ${next} to the person with browser_request_human.`,
  ].join("\n");
  return { content: [{ type: "text", text }], ...(ok ? {} : { isError: true }) };
}

/** What a checkbox click saw when it did not pass: the widget it was, and whether images came. */
type LocalOutcome = ToolResult | string | { images: true; widget: CaptchaWidget };

/**
 * Puts a token where the widget's form reads it, and calls the widget's callback. The fields
 * are set from Patchright's isolated world, like every other turno script; the callback is a
 * function of the page's own scripts, so only that call runs in the page's main world.
 */
async function applyToken(
  page: Page,
  widget: CaptchaWidget,
  token: string,
  parts: { name: string; value: string }[] = [],
): Promise<{ fields: number; callback: boolean; missing: string[] }> {
  // A solution with parts goes into the fields its own script writes, and only there: a part the
  // page has no field for is dropped and named, never written into a field of another name.
  let missing: string[] = [];
  if (parts.length > 0) {
    const present = await page
      .evaluate(
        (names: string[]) =>
          names.filter((name) => Boolean(document.querySelector(`[name="${CSS.escape(name)}"], #${CSS.escape(name)}`))),
        parts.map((p) => p.name),
      )
      .catch(() => [] as string[]);
    const has = new Set<string>(present);
    const { placed, missing: dropped } = placeable(parts, (name) => has.has(name));
    missing = dropped;
    if (placed.length > 0)
      await page
        .evaluate((fields: { name: string; value: string }[]) => {
          for (const { name, value } of fields)
            for (const el of Array.from(
              document.querySelectorAll(`[name="${CSS.escape(name)}"], #${CSS.escape(name)}`),
            ))
              (el as HTMLTextAreaElement).value = value;
        }, placed)
        .catch(() => undefined);
  }
  const fields = await page.evaluate(
    ({ names, token, frc }: { names: string[]; token: string; frc: boolean }) => {
      const boxes = frc ? Array.from(document.querySelectorAll<HTMLElement>(".frc-captcha")) : [];
      let set = 0;
      for (const name of new Set(names)) {
        for (const el of Array.from(document.querySelectorAll(`[name="${CSS.escape(name)}"], #${CSS.escape(name)}`))) {
          (el as HTMLTextAreaElement).value = token;
          if (frc) el.setAttribute("value", token);
          set++;
        }
      }
      // Friendly Captcha's first release draws its widget again, field included, when the form
      // first gets focus, which would put its own placeholder over the token: a copy takes the
      // widget's place, and the widget goes on drawing into the element it holds, now detached.
      for (const box of boxes) box.replaceWith(box.cloneNode(true));
      return set;
    },
    { names: await fieldNames(page, widget), token, frc: widget.kind === "friendlycaptcha" },
  );
  let callback = false;
  if (widget.callback && /^[A-Za-z_$][\w$.]*$/.test(widget.callback)) {
    callback = await page
      .evaluate(
        ({ path, token }: { path: string; token: string }) => {
          let fn: unknown = window;
          for (const part of path.split(".")) fn = (fn as Record<string, unknown> | undefined)?.[part];
          if (typeof fn !== "function") return false;
          (fn as (t: string) => void)(token);
          return true;
        },
        { path: widget.callback, token },
        { isolatedContext: false },
      )
      .catch(() => false);
  }
  return { fields, callback, missing };
}

/** The configured solver, its key from the environment or the secret store; the key joins the redactor first. */
async function resolveSolver(
  ctx: Parameters<TurnoTool["handle"]>[0],
  source: Exclude<CaptchaSource, { kind: "none" }>,
): Promise<CaptchaSolver> {
  const vault = ctx.vault!;
  const settings = source.settings;
  if (source.kind === "env") {
    vault.redactor.add(source.key, "captcha solver key");
    return taskApiSolver({
      endpoint: settings.endpoint,
      key: source.key,
      ...(ctx.providers?.fetch ? { fetch: ctx.providers.fetch } : {}),
    });
  }
  const item = settings.key.slice("keychain:".length);
  const store = vault.store ?? secretStore(vault.identity.env);
  if (!store) throw new SolverError(`captcha.key names ${settings.key}, but this machine has no secret store`);
  const key = await store.get(item).catch(() => undefined);
  if (key === undefined)
    throw new SolverError(
      `the secret store has no item "${item}" for captcha.key (store it with: ${names().secretSet(item)})`,
    );
  vault.redactor.add(key, "captcha solver key");
  return taskApiSolver({
    endpoint: settings.endpoint,
    key,
    ...(ctx.providers?.fetch ? { fetch: ctx.providers.fetch } : {}),
  });
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: `### Error\n${message}` }], isError: true };
}

function solveSchema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: "browser_solve_captcha",
    title: "Solve the captcha on the page",
    description: [
      "Solve the captcha widget on the current tab (reCAPTCHA v2, hCaptcha, Turnstile, Friendly Captcha, GeeTest v4, the DataDome slider or the PerimeterX hold) through the solver service the person configured for this browser identity, and put the token into the page.",
      "Call it only when a captcha stands between you and a step the person asked for on an account they are authorized to use; then submit the form yourself, before the token expires (about two minutes).",
      "It does not answer full-page browser checks, verify-it's-you prompts or block pages: hand those to the person.",
      "When the person gave this identity their consent and turned the widget on for it, it first answers the check with the browser's own input: a Turnstile or hCaptcha checkbox, Friendly Captcha's start button, a GeeTest or DataDome slide, or a PerimeterX press and hold, once per widget and page load, and asks no solver.",
      "The solver sees the page URL and the widget. A solver's use is logged in the identity's reputation log, and so is every check this browser answers itself.",
    ].join(" "),
    inputSchema: z.object({}),
    type: "action",
  };
}

export interface CaptchaToolOptions {
  /**
   * The outline's state for a check that needs it, for a test that pins the sentences: the state
   * itself, or null for "the addon is in use". Leaving it out asks the addon's own state.
   */
  captchaOutline?: (kind: CaptchaLocalKind) => AddonOutline | null;
}

export function solveCaptchaTool(options: CaptchaToolOptions = {}): TurnoTool {
  let schema: ToolSchema | undefined;
  return {
    get schema() {
      schema ??= solveSchema();
      return schema;
    },
    async handle(ctx) {
      const vault = ctx.vault;
      const page = ctx.stock?.currentPage();
      if (!vault || !ctx.stock)
        return fail("browser_solve_captcha needs a browser identity (turno-browser-mcp --identity <id>)");
      const { identity } = vault;
      let source: CaptchaSource;
      try {
        source = resolveCaptchaSource(readIdentitySettings(identity.id, identity.env)?.captcha, identity.env);
      } catch (error) {
        return fail((error as Error).message);
      }
      const click = vault.captchaClick ? vault.input : undefined;
      if (source.kind === "none" && !click)
        return fail(
          `captcha solving is off for identity "${identity.id}" (${source.reason}); only the person can configure a solver (${names().identity("set", identity.id)} --captcha-provider task-api --captcha-endpoint <url> --captcha-key keychain:<item>). Hand the captcha to the person with browser_request_human.`,
        );
      if (!page) return fail("there is no page open: navigate to the page with the captcha first");
      let url: URL;
      try {
        url = new URL(page.url());
      } catch {
        return fail("the current page has no web address");
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") return fail("the current page is not a web page");
      // Cloudflare's interstitial is waited out, never clicked: a Turnstile inside it is the
      // widget the branches below answer, under its own switch and consent.
      // v3 and the full pages are answered by nobody once the policy names them: say which entry.
      const policyNames = vault.policy?.disabled ?? [];
      const refusedByPolicy = (kind: string): ToolResult | undefined =>
        (policyNames as readonly string[]).includes(`captcha:${kind}`)
          ? fail(
              `this page asks for ${kind} and this identity's policy disables it (captcha:${kind}). Hand it to the person with browser_request_human.`,
            )
          : undefined;

      const settingsRead = readIdentitySettings(identity.id, identity.env);
      const interstitialMode = captchaLocalModes(settingsRead?.captchaLocal, policyNames).interstitial;
      // The policy turns a kind off through `captchaLocalModes`; the interstitial is not one it
      // names on its own (captcha:interstitial is left for #1172).
      if (settingsRead?.consent === "full" && interstitialMode !== "off") {
        const hazard = await readCloudflareCheck(page);
        if (hazard) {
          const waited = await waitInterstitial({ page, context: page.context() });
          if (waited.state === "hang")
            return fail(
              `the browser's check did not clear: ${waited.why}. Hand it to the person with browser_request_human.`,
            );
          if (waited.state === "waiting")
            return fail(
              "the browser's check is still running: call this tool again when the page settles, or hand it to the person with browser_request_human.",
            );
          if (!hazard.turnstile)
            return {
              content: [
                {
                  type: "text",
                  text: "### Captcha\nThe page's own check went away while this browser waited, and nothing was clicked.",
                },
              ],
            };
        }
      }
      const widgets = await findWidgets(page);
      // Under consent the browser's own click goes first: it sends nothing to anyone.
      const settingsNow = readIdentitySettings(identity.id, identity.env);
      const consent = settingsNow?.consent === "full";
      // The checks this browser answers with its own input, never a solver's task: GeeTest's slide
      // is a drag (when the person turned that switch on and the addon reads its outline), the
      // DataDome slide is dragged across its frame and the PerimeterX check is a press and a hold
      // on its button. None of them sends anything to anyone.
      // A kind the person's policy disables stays off, whatever the identity's switches say.
      const modes = captchaLocalModes(settingsNow?.captchaLocal, vault.policy?.disabled ?? []);
      // The pointer, when this browser answers `kind` itself: consent, its switch, and a pointer.
      const pointerFor = (kind: CaptchaLocalKind): HumanInput | undefined =>
        click && captchaLocalAllowed(modes, kind, consent, source.kind !== "none") ? click : undefined;
      // Why a check of this browser's own is not answered: the switch, the policy, consent, the
      // pointer, and GeeTest's addon, each only when it is what holds it back.
      const disabled = vault.policy?.disabled ?? [];
      // The kind's own entry, or the older names the captcha-local module maps onto it.
      const offByPolicy = (kind: CaptchaLocalKind): boolean =>
        disabled.some((f) => f === `captcha:${kind}` || featureKind(f) === kind);
      // The outline's state for a GeeTest check: a test's seam when it gave one (null meaning the
      // addon is in use, so no clause), else the addon's own state.
      const geetestOutline = (kind: CaptchaLocalKind): AddonOutline | undefined => {
        if (!("captchaOutline" in options)) return addonOutline();
        const given = options.captchaOutline?.(kind);
        return given === null || given === undefined ? undefined : given;
      };
      const whyNot = (kind: CaptchaLocalKind): string =>
        [
          // A policy names the entry it used, so the person edits the right place.
          `captchaLocal.${kind} is ${offByPolicy(kind) ? `off by policy (captcha:${kind})` : modes[kind]}`,
          ...(consent ? [] : ["consent is not full"]),
          ...(click ? [] : ["this session has no pointer to play it with"]),
          ...(kind === "geetest" ? outlineReason(geetestOutline(kind)) : []),
        ].join(", ");
      // Kinds this browser answers itself, in the order the page declares them.
      const localWidgets = widgets.filter((w) => (LOCAL_KINDS as readonly string[]).includes(w.kind));
      // A check this browser will actually play: its switch says on (fallback has no step after the
      // slide for these kinds), and GeeTest also needs the addon that reads its outline.
      const playableKind = (kind: CaptchaLocalKind): boolean =>
        modes[kind] === "on" && (kind !== "geetest" || plannerSource() === "native");
      // A widget this browser answers itself and will play comes first: a generic checkbox beside it
      // (a Turnstile on a Cloudflare page that also carries a slide) is not the check the person is
      // asked about. One it will not play is no answer at all, so the checkbox gets the call, as it
      // did before these kinds existed.
      const playable = localWidgets.find(
        (w) => playableKind(w.kind as CaptchaLocalKind) && pointerFor(w.kind as CaptchaLocalKind),
      );
      // The checks this browser is the answer to and cannot play, for the refusal when no checkbox
      // took the call either.
      const unplayable = localWidgets.map((w) => w.kind as CaptchaLocalKind);
      // The checkboxes the click can answer: a checkbox the policy names is not answered, and the
      // next one it allows gets the call, the way #1127 leaves the call to a checkbox when a local
      // check will not play. Every other path below checks the policy for itself.
      const checkboxAllowed = (w: CaptchaWidget): boolean =>
        !(policyNames as readonly string[]).includes(`captcha:${w.kind}`);
      // The checkboxes of the page, which is what "widget N of M" counts: every one the finder
      // read, the ones the policy names included, in the order the page shows them, so the answer
      // says where the widget is and not what this call could do. An invisible widget is not a
      // checkbox and takes no place. The selection below still reads `widgets`, unchanged.
      const checkboxes = widgets
        .filter((w) => !(LOCAL_KINDS as readonly string[]).includes(w.kind))
        .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER));
      // The invisible ones are not checkboxes, so they take no place in the count; a widget that
      // is invisible, the one the solver answers on an invisible reCAPTCHA, has no position to give.
      const visibleCount = checkboxes.filter((w) => w.invisible !== true).length;
      const checkboxLabel = (w: CaptchaWidget): string => {
        if (w.invisible === true) return "";
        const at = checkboxes.filter((c) => c.invisible !== true).indexOf(w) + 1;
        return ` (widget ${at} of ${visibleCount} on the page)`;
      };
      const widget =
        playable ??
        widgets.find((w) => !(LOCAL_KINDS as readonly string[]).includes(w.kind) && checkboxAllowed(w)) ??
        widgets.find((w) => !(LOCAL_KINDS as readonly string[]).includes(w.kind)) ??
        widgets[0];
      if (!widget) {
        // A v3 page has nothing to answer: say so instead of looking for a grid that is not there.
        const v3 = await readRecaptchaV3(page);
        if (v3) {
          const named = (policyNames as readonly string[]).includes("captcha:recaptcha-v3");
          return {
            content: [
              {
                type: "text",
                text: `### Captcha\n${recaptchaV3Note(v3)}${named ? " This identity's policy names reCAPTCHA v3 (captcha:recaptcha-v3)." : ""}`,
              },
            ],
          };
        }
        // A page the policy names says so, instead of the generic list.
        if ((policyNames as readonly string[]).includes("captcha:full-page"))
          return fail(
            "this page asks for a full-page check and this identity's policy disables it (captcha:full-page). Hand it to the person with browser_request_human.",
          );
        return fail(
          "no captcha widget this tool can answer is on the current page (reCAPTCHA v2, hCaptcha, Turnstile, Friendly Captcha, GeeTest v4, the DataDome slider, the PerimeterX hold). A full-page browser check, a verify-it's-you prompt or a block page is for the person to handle in the window.",
        );
      }
      // Each local check is played only when its switch says on: fallback promises a solver step
      // after the gesture, and none of these has one, so it is no play at all, here or alone.
      const datadome = playableKind("datadome") ? pointerFor("datadome") : undefined;
      if (widget.kind === "datadome" && datadome) {
        const logged = logLocalLine(identity, url.host, "datadome", "drag");
        if (typeof logged === "string") return fail(logged);
        const outcome = await solveDatadome({ page, input: datadome });
        return localOutcome(identity.id, "DataDome (slider)", "drag", outcome.state);
      }
      const perimeterx = playableKind("perimeterx") ? pointerFor("perimeterx") : undefined;
      if (widget.kind === "perimeterx" && perimeterx) {
        const logged = logLocalLine(identity, url.host, "perimeterx", "hold");
        if (typeof logged === "string") return fail(logged);
        const outcome = await solvePerimeterx({ page, input: perimeterx, button: await readPerimeterxButton(page) });
        return localOutcome(identity.id, "PerimeterX (press and hold)", "hold", outcome.state);
      }
      // A GeeTest v3 page is not one this browser answers, whatever the machine has: the page's
      // own traffic says so, and it is decided before the addon, which only v4's slide needs.
      // `tabRequests` is the tab's list filtered to the current document, so a v3 page loaded
      // earlier in this tab does not refuse a v4 page that replaced it.
      if (widget.kind === "geetest" || widgets.some((w) => w.kind === "geetest")) {
        const listed = (await ctx.stock?.tabRequests?.()) ?? [];
        if (await isGeetestV3(listed.map(({ request }) => request.url())))
          return fail(
            "the captcha was not solved: this is GeeTest v3, which this browser does not answer. Hand it to the person with browser_request_human.",
          );
      }
      // GeeTest's fallback has no step after the slide: it is played only when its switch says
      // on and the addon reads the outline. Anything else is for the person, never a task with an
      // empty site key.
      const geetest = playableKind("geetest") ? pointerFor("geetest") : undefined;
      if (widget.kind === "geetest" && geetest) {
        const run = await solveGeetest({
          page,
          policy: policyNames as readonly string[],
          // The tab's own requests hold the challenge the page asked for while it loaded: the
          // same list `browser_network_requests` numbers (the first is the page itself).
          requests: async () => {
            const listed = (await ctx.stock?.tabRequests?.()) ?? [];
            return listed.map(({ request }) => ({
              url: request.url(),
              body: async () =>
                String(
                  (await request
                    .existingResponse()
                    ?.body()
                    .catch(() => "")) ?? "",
                ),
            }));
          },
          context: page.context(),
          input: geetest,
          identity,
          settings: {
            ...(settingsNow?.captchaLocal ? { captchaLocal: settingsNow.captchaLocal } : {}),
            ...(consent ? { consent: "full" as const } : {}),
            ...(settingsNow?.captcha ? { captcha: settingsNow.captcha } : {}),
          },
          ...(source.kind !== "none" ? { timeoutMs: captchaTimeoutMs(source.settings) } : {}),
        });
        // Every refusal from this call is final: it names what the person can do, and the switch,
        // which is on here, would send them to edit a setting that is already right.
        if (run.refusal) return fail(`the captcha was not solved: ${run.refusal}`);
        const passed = run.verdict?.state === "passed";
        return {
          content: [
            {
              type: "text",
              text: [
                "### Captcha",
                `Widget: GeeTest v4 (slide)`,
                passed
                  ? "The slide passed: dragged with this browser's own pointer (consent)."
                  : run.verdict?.state === "failed"
                    ? "The slide was rejected; try again or hand it to the person."
                    : "The slide was not answered by this browser.",
                ...(passed ? [`Logged in the reputation log of "${identity.id}".`, "Next: submit the form now."] : []),
              ].join("\n"),
            },
          ],
          ...(passed ? {} : { isError: true }),
        };
      }

      // A widget this browser answers itself with the pointer has already returned above. One it
      // cannot play now is not a task for the solver, whatever the checkbox of the page did.
      if (LOCAL_KINDS.includes(widget.kind as (typeof LOCAL_KINDS)[number])) {
        const kind = widget.kind as CaptchaLocalKind;
        return fail(
          `a ${kind} check is on the page and this browser does not answer it now (${whyNot(kind)}). A solver cannot play it either, so it is for the person to handle. Nothing was logged for it.`,
        );
      }
      // A checkbox the policy disables is not clicked and not solved: the call says which policy.
      if (offByPolicy(widget.kind as CaptchaLocalKind))
        return fail(
          `a ${widget.kind} check is on the page and this identity's policy disables it (captcha:${widget.kind}), so this browser neither clicks it nor sends it to a solver. Hand it to the person with browser_request_human.`,
        );
      const local = click
        ? await localClick(
            page,
            widget,
            click,
            identity,
            source.kind !== "none",
            settingsNow?.captchaLocal,
            consent,
            vault.policy?.disabled ?? [],
          )
        : undefined;
      // The click did not pass. It asked for a grid, and the grid plays only when the person
      // turned it on and a model can decide: with it off, the task is the solver's, as it was
      // before the grid existed, and the click's reason does not stand in its way.
      const askedGrid = local !== undefined && typeof local === "object" && "images" in local;
      // The policy names the grid: it does not go to the solver as a token, and the loop does not
      // run. The person gets it, and the refusal says which entry. The checkbox click above stays
      // under captcha:recaptcha, so this only governs the grid.
      if (askedGrid && (policyNames as readonly string[]).includes("captcha:recaptcha-grid")) {
        return refusedByPolicy("recaptcha-grid") ?? fail("the widget's image grid is for the person");
      }
      if (askedGrid && source.kind !== "none" && captchaLocalAllowed(modes, "recaptcha-grid", consent, true)) {
        // The model is the configured solver's, a tile at a time: no solver, no grid.
        const solver = ctx.providers?.solver ?? (await resolveSolver(ctx, source).catch(() => undefined));
        if (!solver) return fail("the solver configured for this identity cannot decide a tile grid");
        if (solver.tiles !== true)
          return fail(
            `the widget asked for its image grid, and the solver configured for this identity (${solver.label}) cannot read a grid's tiles, so this browser leaves the grid to the person. Hand it to them with browser_request_human.`,
          );
        const screen: GridScreen = (tiles, prompt) => classifyTiles(solver, tiles, prompt);
        const logged = logLocalLine(identity, url.host, "recaptcha-grid", "grid");
        if (typeof logged === "string") return fail(logged);
        const outcome = await solveGrid({
          page,
          input: click!,
          widget,
          screen,
          onReload: (reason) =>
            recordSolve(identity.id, identity.env, {
              site: url.host,
              widget: "recaptcha-grid",
              provider: LOCAL_CLICK,
              ok: false,
              ...{ why: reason },
            }),
        });
        return localOutcome(identity.id, "reCAPTCHA v2 (image grid)", "grid", outcome.state);
      }
      if (local && typeof local !== "string" && !askedGrid) return local;
      if (source.kind === "none") {
        // A grid with no solver: the refusal that names the grid is the answer, not the click.
        if (askedGrid)
          return fail(
            "the widget asked for its image grid, and this browser answers it only when the person turned recaptcha-grid on and configured a solver whose model decides. Hand it to the person with browser_request_human.",
          );
        // The browser handed the call to a check of its own and did not answer it: say which,
        // and keep the checkbox's own reason so the person sees why it was not clicked either.
        // The checkboxes the solver and the click answer: the local checks are named below.
        const options = widgets
          .filter((w) => !(LOCAL_KINDS as readonly string[]).includes(w.kind))
          .map((w) => WIDGETS[w.kind].label)
          .join(", ");
        if (unplayable.length) {
          const kind = unplayable[0]!;
          return fail(
            `no checkbox click (${local}) among ${options}, and a ${kind} check is on the page and this browser does not answer it now (${whyNot(kind)}). A solver cannot play it either, so it is for the person to handle. Nothing was logged for it.`,
          );
        }
        return fail(
          `no checkbox click (${local}) among ${options}, and no captcha solver is configured. Hand it to the person with browser_request_human.`,
        );
      }
      const settings = source.settings;
      const timeoutMs = captchaTimeoutMs(settings);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      const onAbort = () => controller.abort();
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      const started = Date.now();
      const log = (ok: boolean) => {
        try {
          recordSolve(identity.id, identity.env, {
            site: url.hostname,
            widget: widget.kind,
            provider: settings.provider,
            ok,
          });
        } catch {
          /* the log is best effort; a full disk must not break a tool call */
        }
      };
      let solver: Awaited<ReturnType<typeof resolveSolver>>;
      try {
        solver = ctx.providers?.solver ?? (await resolveSolver(ctx, source));
      } catch (error) {
        // The solver could not be built (no secret store, no item in it, or an endpoint that is not
        // a URL): that is not a check the browser can answer itself, so it goes to the person.
        log(false);
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        return fail(
          `the captcha was not handed to a solver: ${(error as Error).message}. Hand it to the person with browser_request_human.`,
        );
      }
      try {
        const solved = await solver.solve({ widget, pageUrl: page.url(), signal: controller.signal });
        // Turnstile answers with a token and, when the solution also names the sitekey and action
        // it was solved for, the values its script would have written beside the token.
        const answer =
          widget.kind === "turnstile" && solved.parts === undefined && solved.token
            ? { ...solved, parts: turnstileTokenParts(solved.token) }
            : solved;
        const applied = await applyToken(page, widget, answer.token, answer.parts);
        log(true);
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        const placed =
          applied.fields || applied.callback
            ? `Token put into the page${applied.fields ? ` (${applied.fields} response field${applied.fields === 1 ? "" : "s"})` : ""}${applied.callback ? `; the widget's callback ${widget.callback} ran` : ""}.`
            : "The page has no response field or callback for the token yet; its widget script may not have loaded. Try again after it shows.";
        return {
          content: [
            {
              type: "text",
              text: [
                "### Captcha",
                `Widget: ${WIDGETS[widget.kind].label}${visibleCount > 1 ? checkboxLabel(widget) : ""}`,
                `Solver: ${solver.label}, ${seconds} s (${source.kind === "env" ? `key from ${CAPTCHA_ENV.key} in the environment` : "key from identity.json"})`,
                placed,
                `Logged in the reputation log of "${identity.id}".`,
                "Next: submit the form now; the token expires in about two minutes.",
              ].join("\n"),
            },
          ],
          ...(applied.fields || applied.callback ? {} : { isError: true }),
        };
      } catch (error) {
        log(false);
        const why = controller.signal.aborted
          ? `the solver did not answer within ${timeoutMs / 1000} s`
          : (error as Error).message;
        return fail(
          `the captcha was not solved: ${why}. Hand it to the person with browser_request_human, or ask them to answer it in the browser window.`,
        );
      } finally {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}
