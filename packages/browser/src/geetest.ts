/**
 * A GeeTest v4 slide puzzle, answered with this browser's own pointer.
 *
 * The puzzle never shows a widget until it is opened: its first challenge comes from
 * `gcaptcha4.geetest.com/load` when the page asks for it, and each answer goes to `/verify`. The
 * page's traffic is read as it happens (Captain reads the same two bodies): the challenge type
 * picks the answer, `bg` and `slice` are the images the piece is cut from, and `result` in the
 * `/verify` answer says whether it passed.
 *
 * Only the `slide` type is answered here. It is the one with a measured answer (the piece's
 * outline in the background, `captcha-core/image.ts` in Rust), and it is the one the person turns
 * on with `captchaLocal.geetest`; every other type of the same widget is `geetest-beta` and is
 * handed to the solver.
 */

import type { BrowserContext, Page } from "patchright-core";
import type { CaptchaSolver } from "./captcha.js";
import { taskApiSolver } from "./captcha.js";
import { bestX, slideDistance } from "./captcha-core/image.js";
import type { HumanInput } from "./human-input.js";
import { personaFor } from "./humanize.js";
import { addonOutline, decodeGray, drag, outlineAnswer, outlineReason, plannerSource } from "./native-core.js";
import { type CaptchaSettings, allowedEndpoint } from "./opt-in-settings.js";

/** One request of the tab, as upstream's tab keeps it (`upstream.ts`, `browser_network_requests`). */
export interface TabRequest {
  url: string;
  /** The response body as text, when the tab still holds it; a request still arriving has none. */
  body?: () => Promise<string | undefined>;
}

/** How many puzzles one load answers before the browser gives up (Captain's limit). */
const MAX_PUZZLES = 12;
/** How many drags may be refused before the browser gives up. */
export const MAX_MISSES = 3;
/** How long the loop waits before reading the fresh lot a refused drag brings. */
const RETRY_WAIT_MS = 500;
/** How long a whole answer may take when the caller sets no box: the time its misses would take. */
const MISSES_END_MS = MAX_MISSES * (RETRY_WAIT_MS + 8_000);

/** What a `/load` body told the page: the challenge it is, and the images it draws. */
export interface GeetestChallenge {
  /** `slide` and the beta types (`nine`, `icon`, `winlinze`, `canvas`, `ai`...). */
  type: string;
  /** The lot the next `/verify` answers to. */
  lotNumber?: string;
  /** The background and the piece, as the bodies the page downloaded. */
  bg?: Uint8Array;
  slice?: Uint8Array;
  /** Where the piece sits in the frame, in CSS px, when the page says so. */
  pieceTop?: number;
}

export type GeetestVerdict = { state: "passed" } | { state: "failed" } | { state: "asked-again" };

/**
 * Reads one network answer: the bodies this solver cares about, from their URL and body. `load`
 * is a challenge (or a failure the page will report), `verify` is the verdict, and anything else
 * is not a captcha answer at all.
 */
export function readGeetest(
  body: string,
  url: string,
): { kind: "load"; challenge: GeetestChallenge } | { kind: "verify"; verdict: GeetestVerdict } | undefined {
  const jsonp = /\{[\s\S]*\}/.exec(body)?.[0];
  if (!jsonp) return undefined;
  let root: Record<string, unknown>;
  try {
    root = JSON.parse(jsonp) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (/\/verify\b/.test(url)) {
    const data = (root.data ?? {}) as Record<string, unknown>;
    const result = typeof data.result === "string" ? data.result : typeof root.result === "string" ? root.result : "";
    if (result === "success") return { kind: "verify", verdict: { state: "passed" } };
    if (result === "fail" || result === "forbidden") return { kind: "verify", verdict: { state: "failed" } };
    return { kind: "verify", verdict: { state: "asked-again" } };
  }
  if (/\/load\b/.test(url)) {
    const data = (root.data ?? root) as Record<string, unknown>;
    // Without a type this is not the challenge an answer goes to: the page's other traffic is
    // not read as one.
    if (typeof data.captcha_type !== "string" || data.captcha_type === "") return undefined;
    const type = data.captcha_type;
    const lot = typeof data.lot_number === "string" ? data.lot_number : undefined;
    return { kind: "load", challenge: { type, ...(lot ? { lotNumber: lot } : {}) } };
  }
  return undefined;
}

/** The two image bodies of a `/load` answer, decoded from the `data.bg` and `data.slice` base64. */
export function geetestImages(load: Record<string, unknown>): { bg?: Uint8Array; slice?: Uint8Array } {
  const data = (load.data ?? load) as Record<string, unknown>;
  const decode = (value: unknown): Uint8Array | undefined =>
    typeof value === "string" && value.length > 0 ? Uint8Array.from(Buffer.from(value, "base64")) : undefined;
  const bg = decode(data.bg);
  const slice = decode(data.slice);
  return { ...(bg ? { bg } : {}), ...(slice ? { slice } : {}) };
}

export interface GeetestRun {
  /** Why it did not start, when it did not. */
  readonly refusal?: string;
  /** The outcome, once the puzzle is answered. */
  readonly verdict?: GeetestVerdict;
  /**
   * The refusal needs no wrapper: it names what the person can do, and the caller shows it as it
   * is. Set on every refusal this call decides for itself.
   */
  readonly final?: true;
}

/** The settings of `identity.json` this file reads, as `captcha-local.ts` resolves them. */
interface GeetestSettings {
  captchaLocal?: { geetest?: "on" | "fallback" | "off" };
  consent?: "full";
  captcha?: CaptchaSettings | false;
}

export interface GeetestOptions {
  page: Page;
  /**
   * The tab's own requests, in order: the challenge the page asked for while it loaded is here
   * even when the solver is called after it (the common case). Absent in a caller without a tab.
   */
  requests?: () => Promise<readonly TabRequest[]>;
  context: BrowserContext;
  /** The identity's human input, which keeps where its own pointer last was. */
  input: HumanInput;
  identity: { id: string; env: NodeJS.ProcessEnv };
  /** The identity's settings, already resolved: the `geetest` switch, the consent and the solver. */
  settings: GeetestSettings;
  /** The policy's captcha entries, which a kind the caller names is checked against first. */
  policy?: readonly string[];
  /** A budget already spent for this site, if the caller counted one. */
  budgetExhausted?: string;
  /** How long the whole answer may take across lots (two minutes); each round gets `timeoutMs`. */
  maxTotalMs?: number;
  /** How long a verdict may take. */
  timeoutMs?: number;
}

// The GeeTest traffic, as the tab's request list names it.
const GEETEST_TRAFFIC = "/gcaptcha4.geetest.com/";
const VERIFY_TRAFFIC = `${GEETEST_TRAFFIC}verify`;

/** Whether a request URL is a GeeTest `/load` answer or a `/verify` one. */
function isGeetestTraffic(url: string): boolean {
  return url.includes(GEETEST_TRAFFIC);
}

/** The v3 API hosts, exact: `api.geetest.com` and its v6 host, and the `geevisit` fallback. */
const V3_API_HOSTS = ["api.geetest.com", "apiv6.geetest.com", "api.geevisit.com"];

/** The traffic of a GeeTest v3 page: its API's `get.php`/`gettype.php`, a `gt` and `challenge`
 * pair on the v3 API, or the `gt.js` loader the static host serves before any of them. */
function isGeetestV3Traffic(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (V3_API_HOSTS.includes(parsed.hostname)) {
      if (parsed.pathname.endsWith("/get.php") || parsed.pathname.endsWith("/gettype.php")) return true;
      return Boolean(parsed.searchParams.get("gt") && parsed.searchParams.get("challenge"));
    }
    return parsed.hostname === "static.geetest.com" && parsed.pathname.endsWith("/static/js/gt.js");
  } catch {
    return false;
  }
}

/**
 * Whether the tab's own requests are a v3 GeeTest's, which this browser does not answer. The tool
 * asks before it decides whether a slide could be played, since the answer does not depend on it.
 */
export async function isGeetestV3(urls: readonly string[]): Promise<boolean> {
  return urls.some(isGeetestV3Traffic);
}

/** The same check over a request list, for this file's own path. */
async function isGeetestV3FromRequests(requests: GeetestOptions["requests"]): Promise<boolean> {
  const list = await requests?.().catch(() => [] as readonly TabRequest[]);
  return isGeetestV3((list ?? []).map((request) => request.url));
}

/**
 * Answers one GeeTest slide. It listens to the page's network, waits for the challenge the page
 * asks for, and answers it with a drag if the person turned the switch on; every other case is
 * refused, naming what the person can do. No solver task is sent for any GeeTest type: its answer
 * cannot be handed to the page yet. Nothing is sent outside this browser.
 */
export async function solveGeetest(options: GeetestOptions): Promise<GeetestRun> {
  const { page, identity, settings, input } = options;
  // The policy first: a kind it names is neither played nor sent, and the refusal says which.
  // The policy's beta entry governs the beta types alone; the slide is `captcha:geetest`, checked
  // with the switch below, and its refusal waits until the type the page asked for is known.
  const betaRefused = (options.policy ?? []).includes("captcha:geetest-beta");
  const allowed = settings.consent === "full" && settings.captchaLocal?.geetest === "on";
  // The size of the round's box, in the plan's terms: it grows with each new lot, up to two minutes.
  const timeoutMs = options.timeoutMs ?? 30_000;
  // One slide answered in a few seconds; the box bounds a page that keeps asking for fresh lots,
  // and a drag that finds no distance, so a stuck page ends in a verdict and not in the caller's
  // own timeout.
  const overallMs = options.maxTotalMs ?? MISSES_END_MS;
  const overallStart = Date.now();
  // The entry is named, and the hand-off is the step that works: this browser answers no beta
  // type, so removing the entry would only buy the loop and the refusal after it.
  const betaRefusal =
    "the identity's policy names captcha:geetest-beta, and this challenge is one of the beta types, which this browser does not answer. Hand it to the person with browser_request_human";
  if (options.budgetExhausted) return { refusal: options.budgetExhausted, final: true };
  // A v3 GeeTest is not a challenge this browser answers at all, whatever the machine has: the
  // page's own traffic says so, and it is read before anything asks for a build.
  if (await isGeetestV3FromRequests(options.requests))
    return {
      refusal: "this is GeeTest v3, which this browser does not answer. Hand it to the person",
      final: true,
    };
  // The slide's answer is the core's outline scan: without the addon there is no answer to play,
  // and a drag with no distance is refused before it starts rather than tried and dropped.
  if (allowed && plannerSource() !== "native") return { refusal: slideRefusal(settings), final: true };
  // What the page asked for while it loaded, from the tab's own requests, before new listeners.
  // A body that cannot be read here leaves nothing known, which is the refusal this branch had.
  const early = options.requests ? await earlyChallenge(options.requests).catch(() => undefined) : undefined;
  // With the switch not on and no solver, the page is still read first: a challenge whose type
  // the answers name is refused for what it is, and only a type never read leaves the policy's
  // beta entry as the reason. Saying the beta entry for a slide sends the person to remove an
  // entry that does not govern it.
  if (!allowed && !(await solverFor(identity, settings.captcha))) {
    const known = early?.type;
    if (betaRefused && known !== undefined && known !== "slide") return { refusal: betaRefusal, final: true };
    if (known === "slide") return { refusal: slideRefusal(settings), final: true };
    return {
      refusal: betaRefused ? betaRefusal : "captchaLocal.geetest is off and no solver is configured",
      final: true,
    };
  }
  /**
   * Why the slide is not played, from the state that keeps it, and only from what keeps it: a
   * switch that says on is no reason, and a consent that is full is none either.
   */
  function slideRefusal(state: GeetestSettings): string {
    let switchOn = false;
    if (state.captchaLocal?.geetest === "on") switchOn = true;
    const reasons = [
      ...(switchOn ? [] : [`captchaLocal.geetest is ${state.captchaLocal?.geetest ?? "off"}`]),
      ...(switchOn || state.consent === "full" ? [] : ["consent is not full"]),
      ...slideOutlineReason(),
    ];
    return `the slide was not answered: ${reasons.join(", ")}. Hand it to the person`;
  }

  /**
   * Why the slide's outline cannot be read, from the same data `captcha.ts` reads: one sentence per
   * case, and a platform with no package is never told to build one that does not exist for it.
   */
  function slideOutlineReason(): string[] {
    return outlineReason(addonOutline());
  }

  // The last challenge and the last verdict the page saw, filled as its answers arrive, in order.
  const seen: { challenge?: GeetestChallenge; verdict?: GeetestVerdict } = {};
  // The newest lot the page asked for, which a refused drag replaces: read again before a retry.
  // Shared with the policy's beta refusal, so both decide on the same challenge.
  const challengeReading: { value?: GeetestChallenge } = {};
  let proof: Promise<void> = Promise.resolve();
  const onResponse = (response: { url(): string; text(): Promise<string> }) => {
    const url = response.url();
    if (!isGeetestTraffic(url)) return;
    proof = proof.then(async () => {
      const text = await response.text().catch(() => "");
      const parsed = readGeetest(text, url);
      if (parsed?.kind !== "load") return;
      const json = /\{[\s\S]*\}/.exec(text)?.[0];
      const images = json ? geetestImages(JSON.parse(json) as Record<string, unknown>) : {};
      seen.challenge = { ...parsed.challenge, ...images };
      seen.verdict = undefined;
    });
  };
  page.on("response", onResponse);
  try {
    const verdict = await answerSlide();
    if (verdict.state === "passed" || verdict.state === "failed") return { verdict };
    // The policy names the beta types and this challenge is one of them: refused before the
    // solver, with the entry named; a slide is not one of them and keeps its own path. It reads
    // the same last challenge the loop does, so a type learned on a refresh is refused here too.
    const arrived = lastChallenge(challengeReading, seen, early);
    // A challenge with no type is not one the policy can decide: the path below refuses it as
    // the page's own traffic, never as a beta type guessed.
    if (betaRefused && arrived?.type !== undefined && arrived.type !== "slide")
      return { refusal: betaRefusal, final: true };
    // A slide the loop read and did not answer keeps the answer the loop gave: the browser does
    // answer slides, and "not answered by this browser" is what the caller already says for it.
    if (arrived?.type === "slide" || arrived === undefined) return { verdict };
    // Here is where a task used to be sent, and none is, configured solver or not: GeeTest v4's
    // site reads the challenge's values from its own object, and nothing here can give it one.
    return {
      refusal:
        "this browser did not answer this GeeTest challenge, and a solver's answer cannot be handed to the page yet. Hand it to the person",
      final: true,
    };
  } finally {
    page.off("response", onResponse);
  }

  /** The slide, when its switch is on, its images arrived and the page shows a button. */
  async function answerSlide(): Promise<GeetestVerdict> {
    if (!allowed) return { state: "asked-again" };
    let misses = 0;
    let puzzles = 0;
    let verdictWaited = false;
    while (Date.now() - overallStart < overallMs && puzzles < MAX_PUZZLES && misses < MAX_MISSES) {
      // The verdict is read from the tab's own list: this page emits no network event here.
      const verdict = await lateVerdict(options.requests);
      // A refusal is answered with a fresh lot the page asks for next: the newest one, not a retry.
      if (verdict?.state === "failed") {
        await wait(RETRY_WAIT_MS);
        await refreshChallenge(options.requests, challengeReading);
        continue;
      }
      if (verdict) return verdict;
      if (seen.verdict) return seen.verdict;
      // A kind is read from any answer: a drag is for a slide, and only a slide.
      const challenge = lastChallenge(challengeReading, seen, early);
      // The policy names the beta types, and this challenge is one of them: no puzzle, no solver.
      if (betaRefused && challenge !== undefined && challenge.type !== "slide") return { state: "asked-again" };
      if (challenge?.type === "slide" && challenge.bg && challenge.slice) {
        const button = page.locator(".geetest_btn").first();
        const box = await button.boundingBox({ timeout: 3_000 }).catch(() => null);
        if (!box) {
          // The puzzle opens on its own trigger: a button the page shows first.
          const open = page.locator(".geetest_btn_click").first();
          await open.click({ timeout: 3_000 }).catch(() => undefined);
          await wait(500);
          continue;
        }
        // The piece's place in the frame, from the widget's own boxes, when the page shows them.
        const top = challenge.pieceTop ?? (await pieceOffset(page));
        const reached = outlineAnswer(challenge.bg, challenge.slice, top, Math.round(box.x));
        const distance = reached === undefined ? undefined : slideDistance(reached, Math.round(box.x), 1);
        const byX = distance ?? slideDistance(bestByScore(challenge, top, Math.round(box.x)), Math.round(box.x), 1);
        if (byX === undefined) {
          misses += 1;
          await refreshChallenge(options.requests, challengeReading);
          if (misses >= MAX_MISSES) return { state: "failed" };
          await wait(250);
          continue;
        }
        // The button is where the pointer starts (a real drag begins on it) and the plan goes from
        // there: placing the pointer at the centre first keeps the two in one place.
        const hold = box.width / 2;
        const from = { x: box.x + hold, y: box.y + box.height / 2 };
        const plan = drag(
          from,
          { x: from.x + byX, y: from.y },
          { overshoot: 2 },
          {
            seed: 7,
            persona: personaFor(7),
            level: "full",
          },
        );
        await page.mouse.move(from.x, from.y);
        input.remember(page, from);
        await page.mouse.down();
        await play(page, plan.rows);
        puzzles += 1;
        misses += 1;
        // The verdict takes its wait; a lot that never answers costs that wait, not the whole box.
        if (!verdictWaited) {
          verdictWaited = true;
          await wait(timeoutMs);
          continue;
        }
        const late = await lateVerdict(options.requests);
        if (late) continue;
        await refreshChallenge(options.requests, challengeReading);
        continue;
      }
      await refreshChallenge(options.requests, challengeReading);
      await wait(250);
    }
    // The verdict the last drag earned, when the page answered after the loop's last read.
    return (await lateVerdict(options.requests)) ?? { state: "asked-again" };
  }

  /** The score's answer when the outline has none One verdict wait per round: a lot that never answers costs its wait, not the whole box.
        if (!verdictWaited) {
          verdictWaited = true;
          await wait(timeoutMs);
          const again = await lateVerdict(options.requests);
          if (again) return again.state === "failed" && misses >= MAX_MISSES ? again : again;
        }
        await refreshChallenge(options.requests, challengeReading);
        draggedAt = undefined;
        continue;
      }
      await refreshChallenge(options.requests, challengeReading);
      await wait(250);
    }
    return { state: "asked-again" };
  }

  /** The score's answer when the outline has none: the best x of the piece in the background. */
  function bestByScore(challenge: GeetestChallenge, top: number, left: number): number {
    const bg = decodeGray(challenge.bg!);
    const piece = decodeGray(challenge.slice!);
    if (!bg || !piece) return left;
    return bestX(bg, piece, Math.round(top), Math.max(0, left), bg.width - piece.width)?.x ?? left;
  }
}

/**
 * Where the piece sits in the frame, in the frame's own CSS pixels: the `.geetest_slice` top minus
 * the `.geetest_window` top, as the plan reads it. Zero when the page shows no such pair.
 */
export async function pieceOffset(page: Page): Promise<number> {
  return (
    ((await page
      .evaluate(() => {
        const slice = document.querySelector(".geetest_slice, .geetest_slice_bg");
        const window_ = document.querySelector(".geetest_window");
        if (!slice || !window_) return 0;
        return Math.max(0, Math.round(slice.getBoundingClientRect().top - window_.getBoundingClientRect().top));
      })
      .catch(() => 0)) as number) ?? 0
  );
}

/** Reads the newest lot the tab holds, when the page asked for one the reading does not have. */
async function refreshChallenge(
  requests: GeetestOptions["requests"],
  reading: { value?: GeetestChallenge },
): Promise<void> {
  const newest = await latestChallenge(requests);
  if (newest) reading.value = newest;
}

/** The newest `/load` the tab holds, whether or not the reading has one already. */
async function latestChallenge(requests: GeetestOptions["requests"]): Promise<GeetestChallenge | undefined> {
  return requests ? earlyChallenge(requests) : undefined;
}

/** The verdict of the last `/verify` the tab holds, from its own request list. */
async function lateVerdict(requests: GeetestOptions["requests"]): Promise<GeetestVerdict | undefined> {
  if (!requests) return undefined;
  const list = await requests().catch(() => [] as readonly TabRequest[]);
  const verify = [...list].reverse().find((r) => r.url.includes(VERIFY_TRAFFIC));
  const text = await verify?.body?.().catch(() => undefined);
  if (!verify || !text) return undefined;
  const parsed = readGeetest(text, verify.url);
  return parsed?.kind === "verify" ? parsed.verdict : undefined;
}

/**
 * The last challenge the page asked for: the one a refresh brought, else the last one it served,
 * else the one it asked for while loading. The loop and the policy's beta refusal both read it.
 */
export function lastChallenge(
  read: { value?: GeetestChallenge },
  seen: { challenge?: GeetestChallenge },
  early: GeetestChallenge | undefined,
): GeetestChallenge | undefined {
  return read.value ?? seen.challenge ?? early;
}

/** The last GeeTest `/load` the tab holds, with its images, from its own request list. */
async function earlyChallenge(requests: () => Promise<readonly TabRequest[]>): Promise<GeetestChallenge | undefined> {
  const list = await requests().catch(() => [] as readonly TabRequest[]);
  for (const request of [...list].reverse()) {
    if (!isGeetestTraffic(request.url)) continue;
    const text = (await request.body?.().catch(() => undefined)) ?? "";
    const parsed = readGeetest(text, request.url);
    if (parsed?.kind !== "load") continue;
    const json = /\{[\s\S]*\}/.exec(text)?.[0];
    const images = json ? geetestImages(JSON.parse(json) as Record<string, unknown>) : {};
    return { ...parsed.challenge, ...images };
  }
  return undefined;
}

/**
 * Plays a plan's rows on a page: the pointer along each row and the waits the plan chose. The
 * caller presses the button before the plan and lifts it here, once, at its last row.
 */
async function play(page: Page, rows: readonly (readonly [number, number, number, number])[]): Promise<void> {
  for (const row of rows) {
    await page.mouse.move(row[0], row[1]);
    if (row[2] > 0) await new Promise<void>((resolve) => setTimeout(resolve, row[2]));
  }
  // The plan's last row carries no button: the pointer is lifted there, and once.
  await page.mouse.up();
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A solver the identity configured or its environment names, when its endpoint is allowed. */
function solverFor(
  identity: { env: NodeJS.ProcessEnv },
  captcha: CaptchaSettings | false | undefined,
): CaptchaSolver | undefined {
  const endpoint =
    captcha !== false && captcha ? captcha.endpoint : identity.env.TURNO_BROWSER_CAPTCHA_ENDPOINT?.trim();
  const key = captcha !== false && captcha ? undefined : identity.env.TURNO_BROWSER_CAPTCHA_KEY?.trim();
  if (!endpoint || !allowedEndpoint(endpoint) || !key) return undefined;
  return taskApiSolver({ endpoint, key });
}
