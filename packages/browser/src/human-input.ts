import { AsyncLocalStorage } from "node:async_hooks";
import { randomInt } from "node:crypto";
import type { Frame, Locator, Page } from "patchright-core";
import {
  type ActionLevel,
  type Box,
  type FieldHints,
  HUMANIZE_LEVELS,
  type HumanizeLevel,
  type HumanizeSettings,
  MAX_TYPED,
  type Persona,
  type Point,
  QUICK_PACE,
  QUICK_TYPED,
  Rng,
  autoLevel,
  clickTiming,
  hashSeed,
  isSearchField,
  keyDelays,
  keyHold,
  personaFor,
  pickPoint,
  planMove,
  planWheel,
  readingPause,
  siteOf,
} from "./humanize.js";
import { readDetectedHealth } from "./health-detect.js";
import { readChallenges, readLoggedSites } from "./reputation.js";
import type { HealthCheck } from "./settings.js";
import type { UpstreamTool } from "./upstream.js";
import { vaultHosts } from "./vault.js";

/**
 * Human-like input, the playing half: plays the plans of `humanize.ts` on a page through
 * Playwright's own `page.mouse` and `page.keyboard`, so every event still goes through Chrome's
 * input pipeline (CDP `Input.*`, `isTrusted` events) and every action keeps Playwright's checks
 * (visible, stable, enabled, not covered).
 *
 * It works under the stock tools without changing them: `humanizeTools` gives each input tool
 * (click, hover, type, drag, select, fill form, press key and the coordinate tools) a view of
 * the tab whose locators, mouse and keyboard are humanized, and runs upstream's own handler on
 * it. The tool's schema, its result text and its errors stay upstream's, and `browser_batch`,
 * which runs the same tools, gets the same input.
 *
 * Whatever goes wrong before the action itself (an element that is not there yet, a page that
 * navigated) falls back to Playwright's own call, so the error the agent sees is upstream's.
 */

/** The stock tools whose input is humanized. */
export const HUMANIZED_TOOLS: ReadonlySet<string> = new Set([
  "browser_click",
  "browser_hover",
  "browser_drag",
  "browser_type",
  "browser_fill_form",
  "browser_select_option",
  "browser_press_key",
  "browser_press_sequentially",
  "browser_mouse_move_xy",
  "browser_mouse_click_xy",
  "browser_mouse_drag_xy",
  "browser_mouse_wheel",
]);

/**
 * How long the steps before an action wait for its element: past it, Playwright's own call runs
 * (a plain fill or click, without the human-like path). 1 second was too short on a busy machine,
 * where reading the field or aiming at it can take longer and the action quietly lost its
 * humanize; the wait only runs out when the element is missing, so a longer one costs little.
 */
const PREPARE_TIMEOUT_MS = 3000;

/**
 * What a humanized action keeps of its call's timeout for Playwright's own action (its checks and
 * the press): min(1000 ms, timeout / 2), so half the timeout below 2 s, and at least 1 ms. Each
 * read and each pause of the way to the target (reads, reading pause, wheel, pointer path, the
 * pause before the press) is cut to end where the reserve begins; once less than 1 ms is left
 * before it, the path goes straight to the target and an element not yet read is left to
 * Playwright. The action's timeout is what is left of the call. Without it, a busy machine left
 * the press a few milliseconds and the click timed out halfway, its button maybe already down.
 * This shares the budget; it is not a bound in real time: a pause that resumes late, or a step
 * that takes no timeout of its own (a pointer move, a wheel notch, `count()`, the window's size)
 * answered late, takes from the action, which then gets what is left, at least 1 ms.
 */
const ACTION_RESERVE_MS = 1000;

/** Below this many pixels a side, the center is the only point to aim at. */
const MIN_AIM_PX = 6;

/** A scroll longer than this is a jump (a person drags the scroll bar or presses End). */
const MAX_WHEEL_PX = 3000;

/** How far back the reputation log makes `adaptive` use `full` on a site. */
const ADAPTIVE_WINDOW_MS = 30 * 86_400_000;

/** The sites the identity met a challenge on in the last 30 days (the reputation log), for `adaptive`. */
export function adaptiveSites(id: string, env: NodeJS.ProcessEnv, now: number = Date.now()): string[] {
  try {
    const recent = readChallenges(id, env).filter((e) => now - Date.parse(e.ts) <= ADAPTIVE_WINDOW_MS);
    return [...new Set(recent.map((e) => e.site))];
  } catch {
    return [];
  }
}

/**
 * The host names the typing budget of `auto` never applies to: every site in the identity's
 * reputation log, however old (a challenge, a "verify it's you" or block page, a solved captcha),
 * every origin of its credential vault and the page of its health check, its own or the one a
 * sign-in found (sites it signs in to). Undefined when the log or the vault cannot be read, or
 * the log has a line no site can be read from: then the budget stays off.
 */
export function budgetWatched(id: string, env: NodeJS.ProcessEnv, health?: HealthCheck | false): string[] | undefined {
  try {
    const vault = vaultHosts(id, env);
    const log = readLoggedSites(id, env);
    if (!vault || !log) return undefined;
    const checks = [health || undefined, readDetectedHealth(id, env)].flatMap((c) => {
      try {
        return c ? [new URL(c.url).hostname] : [];
      } catch {
        return [];
      }
    });
    return [...new Set([...log, ...vault, ...checks])];
  } catch {
    return undefined;
  }
}

export interface HumanInputOptions {
  /** A stable name for the persona (the identity id); without it the seed or a random one. */
  persona?: string;
  /** Sites (host names) where `adaptive` starts at `full`. */
  challenged?: Iterable<string>;
  /**
   * Host names whose site (`siteOf`) the typing budget of `auto` skips, or `false` to turn the
   * budget off. A function is asked again at each decision (the host passes `budgetWatched`, so
   * a new vault site or challenge counts at once); when it returns undefined the budget is off.
   * Without it, the budget applies on every site.
   */
  watched?: Iterable<string> | false | (() => Iterable<string> | undefined);
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

type Handle = (context: object, params: unknown, response: unknown, signal?: AbortSignal) => Promise<unknown>;

/** A stock tool with the handler upstream calls (`defineTabTool`). */
interface HandledTool extends UpstreamTool {
  handle: Handle;
}

type TargetResult = { locator: Locator; [key: string]: unknown };

/**
 * A view of `target` where the names in `overrides` are replaced. Every other method is bound
 * to the target itself, so private fields and `this` inside Playwright's classes keep working.
 */
export function overlay<T extends object>(target: T, overrides: Record<string, unknown>): T {
  return new Proxy(target, {
    get(t, prop) {
      if (typeof prop === "string" && Object.hasOwn(overrides, prop)) return overrides[prop];
      const value = Reflect.get(t, prop, t) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(t) : value;
    },
  });
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** True for a character Playwright's keyboard layout has a key for: printable ASCII. */
const onKeyboard = (ch: string) => ch.length === 1 && ch >= " " && ch <= "~";

/** One printable character the layout has no key for (é, ñ, ü): pressed, it is typed as text. */
const offKeyboard = (key: string) =>
  [...key].some((ch) => ch.codePointAt(0)! > 0x7e) &&
  !/\p{Cc}/u.test(key) &&
  [...new Intl.Segmenter().segment(key)].length === 1;

/**
 * Runs in the page: what has the focus when it does not take text (`div#menu`, `the page`), or
 * null when it does, or when it is in a frame or a closed shadow root the page cannot read.
 */
function notTakingText(): string | null {
  let el = document.activeElement;
  for (;;) {
    const inner = el?.shadowRoot?.activeElement ?? (el as HTMLIFrameElement | null)?.contentDocument?.activeElement;
    if (!inner) break;
    el = inner;
  }
  if (!el || el.tagName === "IFRAME" || (el as HTMLElement).isContentEditable) return null;
  if (el === el.ownerDocument.body || el === el.ownerDocument.documentElement) return "the page";
  // The focus is in a closed shadow root the page cannot read: a custom element may keep one, and
  // a div or a span with no tabindex takes the focus only through one.
  const host = /^(DIV|SPAN|P|SECTION|ARTICLE|ASIDE|MAIN|NAV|HEADER|FOOTER|BLOCKQUOTE|H[1-6])$/;
  if (el.tagName.includes("-") || (host.test(el.tagName) && !el.hasAttribute("tabindex"))) return null;
  // By tag and `type`, not instanceof: a field in a frame is built by that frame's constructors.
  const text = ["text", "search", "url", "tel", "email", "password"];
  const field = el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && text.includes((el as HTMLInputElement).type));
  if (field && !(el as HTMLInputElement).readOnly && !(el as HTMLInputElement).disabled) return null;
  return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}`;
}

/**
 * What a type action needs to know about its element, and the hints the typing budget decides
 * on (`isSearchField`). Runs in the page's isolated world and only reads.
 */
function fieldState(el: Element): {
  text: boolean;
  focused: boolean;
  empty: boolean;
  hints: FieldHints;
  frame: string;
} {
  const TEXT_TYPES = ["", "text", "search", "email", "password", "tel", "url", "number"];
  const active = document.activeElement;
  const focused = active === el || (active !== null && el.contains(active));
  const attr = (name: string) => (el.getAttribute(name) ?? "").trim().toLowerCase();
  const form = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.form : el.closest("form");
  const fields = form ? [...form.querySelectorAll("input, textarea")] : [];
  const typeOf = (f: Element) => (f instanceof HTMLInputElement ? f.type.toLowerCase() : "");
  // The document and its open shadow roots (a password field or a sign-out button can sit in one).
  const roots: (Document | ShadowRoot)[] = [document];
  for (let i = 0; i < roots.length && roots.length < 500; i++)
    for (const node of roots[i]!.querySelectorAll("*")) if (node.shadowRoot) roots.push(node.shadowRoot);
  const anywhere = (selector: string, test: (e: Element) => boolean = () => true) =>
    roots.some((r) => [...r.querySelectorAll(selector)].some(test));
  // The sign-out link or form `health-detect.ts` looks for, or a sign-out button: only a
  // signed-in page has one.
  const signOutLink = [
    "logout",
    "log-out",
    "log_out",
    "logoff",
    "log-off",
    "log_off",
    "signout",
    "sign-out",
    "sign_out",
    "cerrarsesion",
    "cerrar-sesion",
    "cerrar_sesion",
    "encerrarsessao",
    "encerrar-sessao",
    "encerrar_sessao",
  ]
    .map((w) => `a[href*="${w}" i], form[action*="${w}" i]`)
    .join(", ");
  const SIGN_OUT =
    /\b(log ?out|sign ?out|log off|sign off)\b|(cerrar|finalizar|terminar) sesi[oó]n|encerrar sess[aã]o|\babmelden\b|d[ée]connexion/i;
  const signOutButton = (e: Element) =>
    SIGN_OUT.test(
      `${e.textContent ?? ""} ${e.getAttribute("aria-label") ?? ""} ${e instanceof HTMLInputElement ? e.value : ""}`,
    );
  const hints: FieldHints = {
    tag: el.tagName.toLowerCase(),
    type: typeOf(el),
    role: attr("role"),
    autocomplete: attr("autocomplete"),
    inputMode: attr("inputmode"),
    enterKeyHint: attr("enterkeyhint"),
    name: attr("name"),
    words: ["id", "placeholder", "aria-label", "title"].map(attr).join(" "),
    landmark: el.closest('search, [role="search"]') !== null,
    formMethod: form ? (form.getAttribute("method") ?? "get").trim().toLowerCase() || "get" : "",
    formFields: fields.filter((f) => f instanceof HTMLTextAreaElement || TEXT_TYPES.includes(typeOf(f))).length,
    formPersonal: fields.some((f) => ["password", "email", "tel"].includes(typeOf(f))),
    pagePassword: anywhere('input[type="password" i]'),
    signedIn:
      anywhere(signOutLink) ||
      anywhere('button, [role="button"], input[type="submit" i], input[type="button" i]', signOutButton),
  };
  // The field's own frame: an embedded sign-in form is judged by its URL, not the page's.
  const frame = location.href;
  if (el instanceof HTMLTextAreaElement) return { text: true, focused, empty: el.value === "", hints, frame };
  if (el instanceof HTMLInputElement)
    return { text: TEXT_TYPES.includes(el.type.toLowerCase()), focused, empty: el.value === "", hints, frame };
  if (el instanceof HTMLElement && el.isContentEditable)
    return { text: true, focused, empty: (el.textContent ?? "") === "", hints, frame };
  return { text: false, focused, empty: true, hints, frame };
}

type FieldState = ReturnType<typeof fieldState>;

/**
 * A vault value's field (`fill-check.ts`), for a humanized fill that goes only through the pinned
 * element: never a selector found again, never a field the page swapped in. `beforeKey` checks,
 * before every key, that the field still holds the focus; `fill` writes the whole value into the
 * element where typing does not apply.
 */
export interface KeyGuard {
  beforeKey(): Promise<void>;
  fill(value: string, options?: Record<string, unknown>): Promise<void>;
  focus(options?: Record<string, unknown>): Promise<void>;
  box(): Promise<Box | null>;
  click(options: { position?: Point; delay?: number; timeout?: number }): Promise<void>;
}

/** A text field with the focus, and its state. */
interface FocusedField {
  locator: Locator;
  state: FieldState;
}

/** A frame's focused text field, open shadow roots included (Playwright's CSS engine pierces them). */
const FOCUSED_FIELD = 'input:focus, textarea:focus, [contenteditable=""]:focus, [contenteditable="true" i]:focus';

/** How long reading the field that took the focus may wait, once the clicked element is gone or unfocused. */
const QUICK_FIELD_MS = 250;

/**
 * The second look, when no field holds the focus yet after that wait: some pages swap the field
 * a little later, once a script of their own has loaded (Wikipedia's search, on a slow machine).
 * Bounded, so a field that never comes back still fails fast.
 */
const LATE_FIELD_MS = 1000;

/**
 * One call's deadline. When the call gives a `timeout`, turno-browser's own steps (reading the
 * element's box, bringing it into view, the pauses and the pointer's path) and Playwright's action
 * after them share it. The steps end where the action's reserve begins (`ACTION_RESERVE_MS`):
 * each read and each pause is cut to what is left before it. Without a timeout, each read is
 * capped at `PREPARE_TIMEOUT_MS`, the pauses run in full and the action keeps Playwright's
 * default.
 */
interface Deadline {
  /**
   * How long one of the call's own reads may take: what is left before the reserve, at most
   * `PREPARE_TIMEOUT_MS`.
   */
  wait(): number;
  /** `ms` of pause, cut to what is left before the reserve (0 once there). */
  pause(ms: number): number;
  /**
   * True once less than 1 ms is left before the action's reserve: no read or pause fits, the path
   * goes straight to the target, and an element not yet read is left to Playwright's own action.
   */
  spent(): boolean;
  /** The options for Playwright's action, with `timeout` cut to what is left of the call. */
  rest<T extends Record<string, unknown> | undefined>(options: T): T;
}

/**
 * The level one tool call asked for in its `_meta.humanize`, for everything that call does: the
 * identity's level (or the server's `--humanize`) stays the default, and a call that overlaps it
 * keeps its own. No restart: the setting of the identity is read once, as the server starts.
 */
const callLevel = new AsyncLocalStorage<HumanizeLevel>();

/** Runs `fn` with humanize at `level` for every action it takes, whatever the identity says. */
export function withHumanizeLevel<T>(level: HumanizeLevel, fn: () => Promise<T>): Promise<T> {
  return callLevel.run(level, fn);
}

/** The level a call runs at now, when it asked for one. */
export function currentCallLevel(): HumanizeLevel | undefined {
  return callLevel.getStore();
}

/** The level in a call's `_meta.humanize`; `error` when it names none of the levels. */
export function callHumanizeLevel(args: Record<string, unknown>): { level?: HumanizeLevel; error?: string } {
  const meta = args._meta as { humanize?: unknown } | undefined;
  const value = meta?.humanize;
  if (value === undefined) return {};
  if (typeof value === "string" && (HUMANIZE_LEVELS as readonly string[]).includes(value))
    return { level: value as HumanizeLevel };
  const names = `${HUMANIZE_LEVELS.slice(0, -1).join(", ")} or ${HUMANIZE_LEVELS.at(-1)}`;
  return { error: `_meta.humanize must be ${names}, not ${JSON.stringify(value)}` };
}

/** The cursor consumes this plan on the first mouse move, without another locator read. */
export const pointerPlans = new WeakMap<Page["mouse"], { from: Point; box: Box }>();

export class HumanInput {
  readonly persona: Persona;
  private readonly rng: Rng;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  /** Where the pointer is on each page, so the next move starts there. */
  private readonly pointers = new WeakMap<Page, Point>();
  /** The URL each page had when it was last acted on, for the reading pause. */
  private readonly seen = new WeakMap<Page, string>();
  private readonly challenged: Set<string>;
  /** The host names the typing budget skips, asked at each decision; undefined when the budget is off. */
  private readonly watched: (() => Iterable<string> | undefined) | undefined;
  /** Sites (`siteOf`) that showed a challenge in this session. */
  private readonly challengedSites = new Set<string>();
  /** The real locator behind each humanized one (a drag's target). */
  private readonly originals = new WeakMap<object, Locator>();

  constructor(
    readonly settings: HumanizeSettings,
    options: HumanInputOptions = {},
  ) {
    const seed = settings.seed ?? randomInt(0, 2 ** 32);
    this.rng = new Rng(seed);
    this.persona = personaFor(settings.seed ?? (options.persona !== undefined ? hashSeed(options.persona) : seed));
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    this.challenged = new Set(options.challenged ?? []);
    const watched = options.watched;
    if (watched === false) this.watched = undefined;
    else if (typeof watched === "function") this.watched = watched;
    else {
      const list = [...(watched ?? [])];
      this.watched = () => list;
    }
  }

  /** A challenge page on this site: `adaptive` uses `full` there from now on, and the budget stays off. */
  noteChallenge(site: string): void {
    this.challenged.add(site);
    this.challengedSites.add(siteOf(site));
  }

  /**
   * Whether the typing budget applies to a field: only under `auto` (a level the identity or the
   * server's flag set explicitly is kept as it is), where `auto` picks `light` (not localhost, not
   * a sign-in, payment or support page, no challenge there in 30 days), on a site with no
   * challenge ever and no saved sign-in, and in a plain search box.
   */
  private budgeted(page: Page, state: { hints?: FieldHints; frame?: string }): boolean {
    if (this.level() !== "auto" || !this.watched || !state.hints || !isSearchField(state.hints)) return false;
    const listed = this.watched();
    if (!listed) return false;
    const sites = new Set([...listed].map(siteOf));
    // The page and the field's own frame (an embedded form from another site) must both qualify.
    for (const url of new Set([page.url(), state.frame ?? page.url()])) {
      if (autoLevel(url, this.challenged, false) !== "light") return false;
      let host: string;
      try {
        host = new URL(url).hostname;
      } catch {
        return false;
      }
      if (sites.has(siteOf(host)) || this.challengedSites.has(siteOf(host))) return false;
    }
    return true;
  }

  /** The level the current call asked for, else the one this input was made with. */
  private level(): HumanizeLevel {
    return callLevel.getStore() ?? this.settings.level;
  }

  /** The level of an action on this page; `readOnly` for a step that only looks (`auto`). */
  levelFor(page: Page, readOnly = false): ActionLevel {
    const level = this.level();
    if (level === "auto") return autoLevel(page.url(), this.challenged, readOnly);
    if (level !== "adaptive") return level;
    try {
      return this.challenged.has(new URL(page.url()).hostname) ? "full" : "light";
    } catch {
      return "light";
    }
  }

  /** Where the pointer is on this page, if it moved there through this module. */
  pointerOf(page: Page): Point | undefined {
    return this.pointers.get(page);
  }

  /** Waits until the plan's clock catches up (each mouse event takes time of its own), within `by`. */
  private async waitUntil(start: number, at: number, by?: Deadline): Promise<void> {
    const lag = at - (this.now() - start);
    if (lag > 0.5) await this.pause(lag, by);
  }

  /** Sleeps `ms`, cut to what `by` leaves before the action's reserve. */
  private async pause(ms: number, by?: Deadline): Promise<void> {
    const cut = by ? by.pause(ms) : ms;
    if (cut > 0) await this.sleep(cut);
  }

  private async viewport(page: Page): Promise<{ width: number; height: number }> {
    const size = page.viewportSize();
    if (size) return size;
    return await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  }

  /** A trusted click inside `box` (page coordinates) at `full`, whatever the page's level (`captcha.ts`). */
  async clickIn(page: Page, box: Box): Promise<void> {
    const point = pickPoint(box, this.rng);
    await this.travel(page, point, Math.min(box.width, box.height), "full", undefined, box);
    const timing = clickTiming("full", this.rng);
    await this.sleep(timing.beforePress);
    await page.mouse.click(point.x, point.y, { delay: timing.press });
  }

  /** Moves the pointer along a planned path to `to`; straight there once `by` is spent. */
  async travel(
    page: Page,
    to: Point,
    targetWidth: number,
    level: "light" | "full",
    by?: Deadline,
    box?: Box,
  ): Promise<void> {
    if (level === "full" && this.seen.get(page) !== page.url()) await this.pause(readingPause(this.rng), by);
    this.seen.set(page, page.url());
    let from = this.pointers.get(page);
    if (!from) {
      // A page the pointer has not been on: it comes in from somewhere in the middle, never (0, 0).
      const vp = await this.viewport(page);
      from = { x: vp.width * this.rng.range(0.3, 0.7), y: vp.height * this.rng.range(0.3, 0.7) };
    }
    const steps = planMove(from, to, targetWidth, level, this.rng, this.persona);
    if (box && steps.length)
      pointerPlans.set(page.mouse, {
        from,
        box,
      });
    else pointerPlans.delete(page.mouse);
    const start = this.now();
    let at = 0;
    for (const step of steps) {
      if (by?.spent()) {
        await page.mouse.move(to.x, to.y);
        break;
      }
      at += step.wait;
      await this.waitUntil(start, at, by);
      if (by?.spent()) {
        await page.mouse.move(to.x, to.y);
        break;
      }
      await page.mouse.move(step.x, step.y);
      this.pointers.set(page, { x: step.x, y: step.y });
    }
    this.pointers.set(page, to);
  }

  /** Scrolls the element into view in wheel notches, with the pointer over the page (`full`). */
  private async wheelIntoView(page: Page, locator: Locator, by: Deadline): Promise<void> {
    const vp = await this.viewport(page);
    for (let round = 0; round < 3 && !by.spent(); round++) {
      const box = await locator.boundingBox({ timeout: by.wait() });
      if (!box) return;
      const center = box.y + box.height / 2;
      if (center >= vp.height * 0.1 && center <= vp.height * 0.9) return;
      const dy = Math.round(center - vp.height * this.rng.range(0.35, 0.55));
      if (Math.abs(dy) > MAX_WHEEL_PX) return;
      if (!this.pointers.has(page)) await this.travel(page, this.inside(vp), 200, "full", by);
      const start = this.now();
      let at = 0;
      for (const step of planWheel(0, dy, this.rng)) {
        if (by.spent()) return;
        at += step.wait;
        await this.waitUntil(start, at, by);
        if (by.spent()) return;
        await page.mouse.wheel(step.dx, step.dy);
      }
      // Chrome animates a wheel scroll for about 150 ms.
      await this.pause(200, by);
      if (by.spent()) return;
      const after = await locator.boundingBox({ timeout: by.wait() });
      if (!after || Math.abs(after.y - box.y) < 1) return; // the wheel does not scroll it: Playwright will
    }
  }

  private inside(vp: { width: number; height: number }): Point {
    return { x: vp.width * this.rng.range(0.35, 0.65), y: vp.height * this.rng.range(0.35, 0.65) };
  }

  /** The deadline of a call with these options (`Deadline`). */
  private deadline(options?: Record<string, unknown>): Deadline {
    const total = typeof options?.timeout === "number" && options.timeout > 0 ? options.timeout : undefined;
    const start = this.now();
    // What is left of the call, with no floor: a step that overran leaves less than nothing.
    const left = () => (total ?? PREPARE_TIMEOUT_MS) - (this.now() - start);
    const reserve = total === undefined ? 0 : Math.max(1, Math.min(ACTION_RESERVE_MS, total / 2));
    // What the call's own steps may still take before the reserve.
    const before = () => (total === undefined ? Number.POSITIVE_INFINITY : left() - reserve);
    return {
      // Asked only while a read fits (`spent` false), so never below 1 ms.
      wait: () => Math.min(PREPARE_TIMEOUT_MS, Math.max(1, before())),
      pause: (ms) => Math.max(0, Math.min(ms, before())),
      spent: () => before() < 1,
      rest: (o) => (total === undefined ? o : ({ ...o, timeout: Math.max(1, left()) } as typeof o)),
    };
  }

  /**
   * Brings the element into view and the pointer onto a point inside it. Undefined when that
   * cannot be done now (not there, hidden, zero size): the caller then runs Playwright's own call.
   */
  private async aim(
    page: Page,
    locator: Locator,
    level: "light" | "full",
    by: Deadline = this.deadline(),
  ): Promise<{ point: Point; box: Box } | undefined> {
    try {
      // Nothing fits before the reserve: not even the window's size or the wheel, so Playwright's action goes at once.
      if (by.spent()) return undefined;
      if (level === "full") await this.wheelIntoView(page, locator, by);
      // No read fits before the reserve any more: Playwright's own action finds the element.
      if (by.spent()) return undefined;
      await locator.scrollIntoViewIfNeeded({ timeout: by.wait() });
      if (by.spent()) return undefined;
      const box = await locator.boundingBox({ timeout: by.wait() });
      if (!box || box.width < 1 || box.height < 1) return undefined;
      const point = pickPoint(box, this.rng);
      await this.travel(page, point, Math.min(box.width, box.height), level, by, box);
      return { point, box };
    } catch {
      return undefined;
    }
  }

  private static position(at: { point: Point; box: Box }): Point {
    return { x: at.point.x - at.box.x, y: at.point.y - at.box.y };
  }

  /** Types `text` at the focus, key by key; `pace` scales the `light` delays. */
  async typeText(page: Page, text: string, level: "light" | "full", pace = 1): Promise<void> {
    const chars = [...text];
    const delays = keyDelays(text, level, this.rng, this.persona, pace);
    let held = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      const hold = keyHold(level, this.rng);
      // The previous key's hold already took part of the gap.
      await this.sleep(Math.max(0, delays[i]! - held));
      held = hold;
      if (ch === "\n") await page.keyboard.press("Enter", { delay: hold });
      else if (onKeyboard(ch)) await page.keyboard.press(ch, { delay: hold });
      else await page.keyboard.insertText(ch); // no key for it on the layout: like an IME commit
    }
  }

  /**
   * A vault value typed key by key into its pinned field: the pointer travels to the element and
   * clicks it, the element is focused and its text selected through the guard, and every key is
   * checked first. A key goes to the page's focus, so a frame that takes the focus between a
   * check and a key can get that key; the next check stops the typing.
   */
  private async typeSecret(
    page: Page,
    guard: KeyGuard,
    value: string,
    level: "light" | "full",
    options?: Record<string, unknown>,
  ): Promise<void> {
    const box = await guard.box();
    if (box && box.width >= 1 && box.height >= 1) {
      const point = pickPoint(box, this.rng);
      await this.travel(page, point, Math.min(box.width, box.height), level);
      const timing = clickTiming(level, this.rng);
      await this.sleep(timing.beforePress);
      // A click the page intercepts is not retried at another element: the focus below decides.
      await guard
        .click({
          position: { x: point.x - box.x, y: point.y - box.y },
          delay: timing.press,
          timeout: PREPARE_TIMEOUT_MS,
        })
        .catch(() => {});
    }
    await guard.focus(options);
    if (value === "") return await guard.fill("", options);
    const chars = [...value];
    const delays = keyDelays(value, level, this.rng, this.persona);
    let held = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      const hold = keyHold(level, this.rng);
      await this.sleep(Math.max(0, delays[i]! - held));
      held = hold;
      await guard.beforeKey();
      if (onKeyboard(ch) && ch !== "\n") await page.keyboard.press(ch, { delay: hold });
      else await page.keyboard.insertText(ch); // no key for it on the layout: committed as text
    }
  }

  /**
   * The focused text field of a frame, the one a page put in place of the clicked field: some
   * sites (Wikipedia's search, many typeaheads) swap the field the snapshot showed for a widget of
   * their own on the first click and move the focus there, and the keys a person types go on to
   * the new one. Looked for only in the clicked field's own frame, with a short wait and, when no
   * field holds the focus yet, one longer look (`LATE_FIELD_MS`), and read in the isolated world,
   * like `fieldState`.
   */
  private async swappedField(page: Page, before: FieldState): Promise<FocusedField | undefined> {
    const frame = HumanInput.frameOf(page, before.frame);
    if (!frame) return undefined;
    // A field that holds the focus is read at once; only when none does yet is the second look taken.
    for (const timeout of [QUICK_FIELD_MS, LATE_FIELD_MS]) {
      let other: Locator;
      let state: FieldState;
      try {
        other = frame.locator(FOCUSED_FIELD).first();
        state = await other.evaluate(fieldState, undefined, { timeout });
      } catch {
        continue;
      }
      return state.text && state.focused ? { locator: other, state } : undefined;
    }
    return undefined;
  }

  /**
   * The frame a field was read in, by the URL `fieldState` gave: the main frame, or the one other
   * frame with that URL. Undefined when it is not there or more than one frame has it, so a field
   * swapped inside a frame is never mistaken for a field of another frame.
   */
  private static frameOf(page: Page, url: string | undefined): Frame | undefined {
    const main = page.mainFrame();
    if (url === undefined || main.url() === url) return main;
    const found = page.frames().filter((f) => f.url() === url);
    return found.length === 1 ? found[0] : undefined;
  }

  /**
   * Clicks into a field unless it has the focus, and says where its text goes:
   *
   * - the field itself, read as focused after a click that went through: typed at the focus;
   * - a field the page put in its place (`swappedField`), only after a click that went through,
   *   and only when both are plain search boxes (`isSearchField`): text never goes to a field of
   *   another kind;
   * - `"element"` when the click failed or the field cannot be read in time (a focus handler that
   *   keeps the page busy) while it is still on the page: the focus may be anywhere, even on the
   *   username field before it, so the text is typed through the element itself (`typeThrough`),
   *   never at the focus;
   * - undefined when the field cannot be aimed at, or it is gone after a failed click or with
   *   nothing in its place: the caller runs Playwright's own call on it.
   */
  private async clickInto(
    page: Page,
    locator: Locator,
    level: "light" | "full",
    before: FieldState,
  ): Promise<FocusedField | "element" | undefined> {
    if (before.focused) return { locator, state: before };
    const at = await this.aim(page, locator, level);
    if (!at) return undefined;
    const timing = clickTiming(level, this.rng);
    await this.sleep(timing.beforePress);
    let clicked = true;
    try {
      await locator.click({ position: HumanInput.position(at), delay: timing.press, timeout: PREPARE_TIMEOUT_MS });
    } catch {
      clicked = false;
    }
    let attached = (await locator.count().catch(() => 0)) > 0;
    if (attached) {
      const own = await locator.evaluate(fieldState, undefined, { timeout: PREPARE_TIMEOUT_MS }).catch(() => undefined);
      // A read that timed out because the page took the element away meanwhile: it is gone.
      if (!own) attached = (await locator.count().catch(() => 0)) > 0;
      if (attached && (!own || !clicked)) return "element";
      if (own?.focused) return { locator, state: own };
    }
    if (!clicked) return attached ? "element" : undefined;
    const swapped = isSearchField(before.hints) ? await this.swappedField(page, before) : undefined;
    if (swapped && isSearchField(swapped.state.hints)) return swapped;
    return attached ? "element" : undefined;
  }

  /**
   * Types `text` through the element itself, key by key at the persona's pace: each key is
   * Playwright's `press` on the element, which focuses it first, so no key goes to another field.
   * What holds text is selected first, so the text replaces it, as fill does.
   */
  private async typeThrough(
    locator: Locator,
    text: string,
    level: "light" | "full",
    empty: boolean,
    options?: Record<string, unknown>,
  ): Promise<void> {
    if (!empty) {
      await locator.press("ControlOrMeta+a", { ...options, delay: keyHold(level, this.rng) });
      if (text === "") return await locator.press("Backspace", { ...options, delay: keyHold(level, this.rng) });
    }
    const chars = [...text];
    const delays = keyDelays(text, level, this.rng, this.persona);
    let held = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      const hold = keyHold(level, this.rng);
      await this.sleep(Math.max(0, delays[i]! - held));
      held = hold;
      if (ch === "\n") await locator.press("Enter", { ...options, delay: hold });
      else if (onKeyboard(ch)) await locator.press(ch, { ...options, delay: hold });
      else await locator.pressSequentially(ch, options); // no key for it on the layout: committed as text
    }
  }

  /**
   * A click's options with humanize off: the same click, at a point of the element a person could
   * have aimed at (`pickPoint`, in its inner 60 percent) instead of its exact center, which no
   * person hits time after time. Only the element's size is read, with no pointer path, so the
   * click costs what Playwright's own does plus one round trip. An element not on the page yet
   * gets Playwright's own click, which waits for it; one that is there has its box read until the
   * browser answers, within the call's deadline (`Deadline`), so a busy machine does not turn the
   * click back into a center click. Too small to aim inside, or with no box (hidden), it gets
   * Playwright's center.
   */
  private async offCenter(
    locator: Locator,
    options?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    if (options?.position !== undefined) return options;
    const by = this.deadline(options);
    // Nothing fits before the reserve: not even counting the element, so Playwright's click goes at once.
    if (by.spent()) return by.rest(options);
    if ((await locator.count().catch(() => 0)) === 0) return by.rest(options);
    if (by.spent()) return by.rest(options);
    const box = await locator.boundingBox({ timeout: by.wait() }).catch(() => null);
    if (!box || box.width < MIN_AIM_PX || box.height < MIN_AIM_PX) return by.rest(options);
    const point = pickPoint({ x: 0, y: 0, width: box.width, height: box.height }, this.rng);
    return by.rest({ ...options, position: point });
  }

  /**
   * A humanized view of one of the page's locators. With a `guard` (a vault value's field), fill
   * goes only through the guard's pinned element (`typeSecret`).
   */
  wrapLocator(locator: Locator, page: Page, guard?: KeyGuard): Locator {
    const original = locator;
    type Options = Record<string, unknown> | undefined;
    const level = () => this.levelFor(page);
    const wrapped = overlay(locator, {
      click: async (options?: Options) => {
        const l = level();
        if (l === "off") return await original.click(await this.offCenter(original, options));
        const by = this.deadline(options);
        const at = await this.aim(page, original, l, by);
        if (!at) return await original.click(by.rest(options));
        const timing = clickTiming(l, this.rng);
        await this.pause(timing.beforePress, by);
        await original.click(by.rest({ ...options, position: HumanInput.position(at), delay: timing.press }));
      },
      dblclick: async (options?: Options) => {
        const l = level();
        if (l === "off") return await original.dblclick(await this.offCenter(original, options));
        const by = this.deadline(options);
        const at = await this.aim(page, original, l, by);
        if (!at) return await original.dblclick(by.rest(options));
        const timing = clickTiming(l, this.rng);
        await this.pause(timing.beforePress, by);
        await original.dblclick(by.rest({ ...options, position: HumanInput.position(at), delay: timing.press }));
      },
      hover: async (options?: Options) => {
        const l = this.levelFor(page, true);
        const by = this.deadline(options);
        const at = l === "off" ? undefined : await this.aim(page, original, l, by);
        await original.hover(by.rest(at ? { ...options, position: HumanInput.position(at) } : options));
      },
      setChecked: async (checked: boolean, options?: Options) => {
        const l = level();
        const by = this.deadline(options);
        const at = l === "off" ? undefined : await this.aim(page, original, l, by);
        await original.setChecked(checked, by.rest(at ? { ...options, position: HumanInput.position(at) } : options));
      },
      selectOption: async (values: never, options?: Options) => {
        const l = level();
        const by = this.deadline(options);
        if (l !== "off") await this.aim(page, original, l, by);
        return await original.selectOption(values, by.rest(options));
      },
      fill: async (value: string, options?: Options) => {
        const l = level();
        if (guard) {
          if (l === "off" || [...value].length > MAX_TYPED) return await guard.fill(value, options);
          return await this.typeSecret(page, guard, value, l, options);
        }
        if (l === "off" || [...value].length > MAX_TYPED) return await original.fill(value, options);
        const state = await original
          .evaluate(fieldState, undefined, { timeout: PREPARE_TIMEOUT_MS })
          .catch(() => undefined);
        if (!state?.text) return await original.fill(value, options);
        const field = await this.clickInto(page, original, l, state);
        if (!field) return await original.fill(value, options);
        if (field === "element") return await this.typeThrough(original, value, l, state.empty, options);
        // The typing budget, decided on the field that has the focus now.
        const quick = this.budgeted(page, field.state);
        if (!field.state.empty) {
          // Typing over a selection replaces it, as fill does.
          await page.keyboard.press("ControlOrMeta+a", { delay: keyHold(l, this.rng) });
          if (value === "") return await page.keyboard.press("Backspace", { delay: keyHold(l, this.rng) });
        }
        // In a plain search box, longer text is inserted at once, at the focus like a key would be.
        if (quick && [...value].length > QUICK_TYPED) return await page.keyboard.insertText(value);
        await this.typeText(page, value, l, quick ? QUICK_PACE : 1);
      },
      pressSequentially: async (text: string, options?: Options) => {
        const l = level();
        if (l === "off" || [...text].length > MAX_TYPED) return await original.pressSequentially(text, options);
        const state = await original
          .evaluate(fieldState, undefined, { timeout: PREPARE_TIMEOUT_MS })
          .catch(() => undefined);
        const field = state ? await this.clickInto(page, original, l, state) : undefined;
        if (!field) return await original.pressSequentially(text, options);
        if (field === "element") return await this.typeThrough(original, text, l, true, options);
        await this.typeText(page, text, l);
      },
      press: async (key: string, options?: Options) => {
        const l = level();
        if (l === "off") return await original.press(key, options);
        await this.sleep(clickTiming(l, this.rng).beforePress);
        await original.press(key, { ...options, delay: keyHold(l, this.rng) });
      },
      dragTo: async (target: Locator, options?: Options) => {
        const to = this.originals.get(target) ?? target;
        const l = level();
        if (l === "off") return await original.dragTo(to, options);
        const from = await this.aim(page, original, l);
        if (!from) return await original.dragTo(to, options);
        const timing = clickTiming(l, this.rng);
        await this.sleep(timing.beforePress);
        await page.mouse.down();
        let box: Box | null = null;
        try {
          await this.sleep(this.rng.range(80, 200));
          box = await to.boundingBox({ timeout: PREPARE_TIMEOUT_MS });
          if (box)
            await this.travel(page, pickPoint(box, this.rng), Math.min(box.width, box.height), l, undefined, box);
          await this.sleep(this.rng.range(60, 150));
        } finally {
          await page.mouse.up();
        }
        if (!box) await original.dragTo(to, options);
      },
    });
    this.originals.set(wrapped, original);
    return wrapped;
  }

  /** A humanized view of the page's mouse (the coordinate tools). */
  private wrapMouse(page: Page): Page["mouse"] {
    const mouse = page.mouse;
    return overlay(mouse, {
      move: async (x: number, y: number, options?: { steps?: number }) => {
        const l = this.levelFor(page, true);
        if (l === "off") return await mouse.move(x, y, options);
        await this.travel(page, { x, y }, 40, l);
      },
      click: async (x: number, y: number, options?: { delay?: number }) => {
        const l = this.levelFor(page);
        if (l === "off") return await mouse.click(x, y, options);
        await this.travel(page, { x, y }, 40, l);
        const timing = clickTiming(l, this.rng);
        await this.sleep(timing.beforePress);
        await mouse.click(x, y, { ...options, delay: options?.delay ?? timing.press });
      },
      wheel: async (dx: number, dy: number) => {
        if (this.levelFor(page, true) !== "full") return await mouse.wheel(dx, dy);
        const start = this.now();
        let at = 0;
        for (const step of planWheel(dx, dy, this.rng)) {
          at += step.wait;
          await this.waitUntil(start, at);
          await mouse.wheel(step.dx, step.dy);
        }
      },
    });
  }

  /** A humanized view of the page's keyboard. */
  private wrapKeyboard(page: Page): Page["keyboard"] {
    const keyboard = page.keyboard;
    return overlay(keyboard, {
      press: async (key: string, options?: { delay?: number }) => {
        // As typing does: no key to press for it, so it goes in like an IME commit. Only a text field
        // takes that: anywhere else the browser drops it without an event or an error.
        if (offKeyboard(key)) {
          const focused = await page.evaluate(notTakingText);
          if (focused)
            throw new Error(
              `Nothing was typed: "${key}" has no key on the keyboard, so it goes in as text, and ${focused === "the page" ? "no element" : focused} has the focus, which takes no text. Click a text field first, or use browser_type on it.`,
            );
          return await keyboard.insertText(key);
        }
        const l = this.levelFor(page);
        if (l === "off") return await keyboard.press(key, options);
        await keyboard.press(key, { ...options, delay: options?.delay ?? keyHold(l, this.rng) });
      },
      type: async (text: string, options?: { delay?: number }) => {
        const l = this.levelFor(page);
        if (l === "off" || [...text].length > MAX_TYPED) return await keyboard.type(text, options);
        await this.typeText(page, text, l);
      },
    });
  }

  /** A view of one of upstream's tabs whose locators, mouse and keyboard are humanized. */
  wrapTab<T extends object>(tab: T): T {
    const page = (tab as unknown as { page: Page }).page;
    const t = tab as unknown as {
      targetLocator(params: unknown): Promise<TargetResult>;
      targetLocators(params: unknown): Promise<TargetResult[]>;
    };
    const view = overlay(page, { mouse: this.wrapMouse(page), keyboard: this.wrapKeyboard(page) });
    return overlay(tab, {
      page: view,
      targetLocator: async (params: unknown) => {
        const r = await t.targetLocator(params);
        return { ...r, locator: this.wrapLocator(r.locator, page) };
      },
      targetLocators: async (params: unknown) =>
        (await t.targetLocators(params)).map((r) => ({ ...r, locator: this.wrapLocator(r.locator, page) })),
    });
  }

  /** A view of upstream's per-session `Context` whose `ensureTab` hands out humanized tabs. */
  wrapContext<T extends object>(context: T): T {
    const c = context as unknown as { ensureTab(...args: unknown[]): Promise<object> };
    return overlay(context, {
      ensureTab: async (...args: unknown[]) => this.wrapTab(await c.ensureTab(...args)),
    });
  }
}

/**
 * The stock tools of one browser, with the input tools running on humanized tabs. Schemas and
 * every other tool are upstream's own objects.
 */
export function humanizeTools<T extends UpstreamTool>(tools: readonly T[], input: HumanInput): T[] {
  return tools.map((tool) => {
    if (!HUMANIZED_TOOLS.has(tool.schema.name)) return tool;
    const handled = tool as unknown as HandledTool;
    const handle: Handle = (context, params, response, signal) =>
      handled.handle(input.wrapContext(context), params, response, signal);
    return { ...tool, handle };
  });
}
