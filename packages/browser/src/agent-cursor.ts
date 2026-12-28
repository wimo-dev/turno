import type { Locator, Page } from "patchright-core";
import {
  type NotchText,
  type OverlayBox,
  type OverlayCommand,
  type OverlayDoing,
  type OverlayReport,
  type OverlayText,
  type OverlayTurn,
  cursorOverlay,
} from "./agent-cursor-overlay.js";
import type { ActionKind, HumanCue, MarkKind } from "./live-effects.js";
import { HUMANIZED_TOOLS, overlay as override, pointerPlans } from "./human-input.js";
import type { PresenceLevel } from "./presence.js";
import type { CursorMode } from "./settings.js";
import { type UiLocale, uiStrings } from "./ui-strings.js";
import type { UpstreamTool } from "./upstream.js";

/**
 * The agent cursor drawn in the page (`cursor: "on"`, and the fallback of the one Chrome draws,
 * `agent-cursor-cdp.ts`): while an agent drives a browser someone can see (a headed Chrome
 * window, or any browser with the live view on), each page shows who is at work and where. A Figma-like
 * arrow with the agent's name glides to each element it acts on, a ring marks the element, a
 * click leaves a ripple, a field being typed into gets a typing bubble, and light around the
 * window's edge with a badge ("turno · Claude Code at work", "your turn", "you have the controls") goes around the page
 * while calls run; at presence `visual` and `balanced` a notch at the top says it instead (`notch`). Several agent sessions on one identity's Chrome (`"sharing": "tabs"`) each
 * get a cursor and a color of their own.
 *
 * The coordinates are the agent's own: the input tools run on a view of the tab (`CursorInput`)
 * that reads the target's box before each action, as `human-input.ts` does for human-like input.
 * Nothing follows the real mouse, so the user's own pointer never moves the agent's cursor.
 * With humanize on, its pointer path goes through the same view, so the arrow follows the curve.
 *
 * What the page draws is the overlay of `agent-cursor-overlay.ts`, built on first use in each
 * document and kept out of the model's view: out of the accessibility tree (snapshots), out of
 * `document.body` (read), never a hit target, and hidden while the model's screenshot is taken
 * (`hiddenDuring`). Recordings and the live view keep it: they are for the person, with one
 * exception: a headless browser that no one watches draws nothing (below), so its recordings show
 * no highlight or failure box.
 *
 * Drawing costs round trips to Chrome, and a headless browser that no one watches (no live view
 * open, no side panel) has nobody to draw for. There `watched` (set by the host for `auto`) says
 * so at the start of each call, and a call that begins unwatched draws nothing: no box measured,
 * no batch sent, the action runs as it is. A viewer that connects mid-call gets the cursor from
 * the next call on.
 */

/** The longest a sign-in holds the notch's words when it never settles: a hung login lets the light go. */
const SIGN_IN_HOLD_MS = 180_000;
/** A run ends after this long with no call, as the live view reads it (`live-page.ts`). */
const RUN_IDLE_MS = 20_000;

/** What the policy needs to know about the browser being launched. */
export interface CursorContext {
  /** Chrome runs without a window. */
  headless: boolean;
  /** The live view is on for the identity. */
  live: boolean;
  /** The engine that runs it; read mode lays out no page to draw on. */
  engine: string;
}

/**
 * Whether the agent cursor is drawn: never in read mode, always with `on`, and with `auto` (the
 * default) when someone can see the browser: a Chrome window, or the live view.
 */
export function resolveCursor(mode: CursorMode | undefined, ctx: CursorContext): boolean {
  if (ctx.engine === "lightpanda") return false;
  const m = mode ?? "auto";
  if (m === "off") return false;
  if (m === "on") return true;
  return !ctx.headless || ctx.live;
}

/** One color per agent session, in order: turno's blue first. */
export const CURSOR_COLORS = ["#2b59ff", "#e8590c", "#2f9e44", "#ae3ec9", "#d6336c", "#0c8599"] as const;

/** The longest glide to a target: long enough to follow, short enough to cost little. */
export const MAX_GLIDE_MS = 300;

export interface Point {
  x: number;
  y: number;
}

/** A stroke that searches down to `box` over `ms` (`agent-cursor-overlay.ts`), in document `doc`. */
export interface Seek {
  from?: Point;
  box: OverlayBox;
  ms: number;
  doc?: number;
}

/** How long the arrow takes from `from` to `to`: a short base plus the distance, capped. */
export function glideMs(from: Point | undefined, to: Point, max: number = MAX_GLIDE_MS): number {
  if (max <= 0) return 0;
  if (!from) return Math.min(max, 160);
  const d = Math.hypot(to.x - from.x, to.y - from.y);
  if (d < 2) return 0;
  return Math.round(Math.min(max, 100 + d * 0.25));
}

/**
 * When the stroke that searches down to the target runs (`presence`): on every action at
 * `visual`, on the first action of each document at `balanced`.
 */
export type StrokeMode = "every" | "first";

/** The stroke each level runs: every action at `visual`, each page load's first at `balanced`. */
export function strokeModeOf(level: "visual" | "balanced"): StrokeMode {
  return level === "visual" ? "every" : "first";
}

/** Whether a level draws anything of its own in the page (the edge light, the stroke, the stuck state). */
export function presenceDraws(level: PresenceLevel): level is "visual" | "balanced" {
  return level === "visual" || level === "balanced";
}

/**
 * What a level adds to the agent cursor's options: at `visual` and `balanced`, the palette, the
 * stroke, the notch in place of the badge and, at `balanced`, the edge light next to Chrome's
 * highlight. Nothing at `off` (the default), `auto` or `fast`: the cursor runs as it did before presence.
 */
export function presenceCursorOptions(
  level: PresenceLevel,
  palette?: readonly [string, string, string],
): Pick<AgentCursorOptions, "palette" | "light" | "stroke" | "notch"> {
  if (!presenceDraws(level)) return {};
  return {
    ...(palette ? { palette } : {}),
    ...(level === "balanced" ? { light: true } : {}),
    stroke: strokeModeOf(level),
    notch: true,
  };
}

/**
 * Search budget for a first balanced stroke or a short humanized path.
 */
export const FIRST_STROKE_MS = 320;

/** The shortest a stroke runs, so that it reads as a line rather than a blink. */
const STROKE_MIN_MS = 360;

/**
 * How long the stroke runs for one action, 0 for none. At `every` it starts with the arrow's
 * glide and lasts as long, at least `STROKE_MIN_MS`: the action waits only for the glide, as
 * before, and a short glide's stroke finishes while the action goes on. An arrow already on the
 * target gets no stroke; one that `followed` humanize's path there gets `FIRST_STROKE_MS`. At
 * `first` it runs on a document's first action only. Reduced motion, and the steps of a batch, a
 * replay or an act run, get none: the box alone.
 */
export function strokeMs(
  mode: StrokeMode | undefined,
  a: { glide: number; reduced: boolean; step?: boolean; first?: boolean; followed?: boolean },
): number {
  if (!mode || a.reduced || a.step) return 0;
  if (mode === "first") return a.first ? FIRST_STROKE_MS : 0;
  if (a.followed) return FIRST_STROKE_MS;
  return a.glide <= 0 ? 0 : Math.max(STROKE_MIN_MS, a.glide);
}

/** The center of a box. */
export function centerOf(box: OverlayBox): Point {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** True when some of the box is inside a viewport of this size. */
export function inView(box: OverlayBox, view: { width: number; height: number }): boolean {
  return box.x + box.width > 0 && box.y + box.height > 0 && box.x < view.width && box.y < view.height;
}

/**
 * The agent's name as people know it, from the client name it sends in `initialize`
 * (`clientInfo.name`): "claude-code" reads "Claude Code", "codex-mcp-client" reads "Codex". A
 * name turno does not know is shown as sent; a "(2)" turno added to tell sessions apart stays.
 */
export function agentName(client: string): string {
  const raw = client.trim();
  const m = /^(.*?)(\s\(\d+\))?$/.exec(raw);
  const base = (m?.[1] ?? raw).trim();
  const suffix = m?.[2] ?? "";
  const known: [RegExp, string][] = [
    [/^turno-browser-do$/i, "Terminal"],
    [/^claude[-_ ]?code$/i, "Claude Code"],
    [/^claude[-_ ]?ai$/i, "Claude"],
    [/^codex([-_ ]mcp[-_ ]client)?$/i, "Codex"],
    [/^cursor([-_ ]vscode)?$/i, "Cursor"],
    [/^(github[-_ ])?copilot([-_ ]cli)?$/i, "Copilot"],
    [/^gemini([-_ ]cli)?([-_ ]mcp[-_ ]client)?$/i, "Gemini CLI"],
    [/^windsurf([-_ ]client)?$/i, "Windsurf"],
    [/^(visual studio code|vscode)$/i, "VS Code"],
  ];
  const pretty = known.find(([re]) => re.test(base))?.[1];
  return `${pretty ?? base}${suffix}`;
}

/** The host of an address as the notch shows it, without "www."; "" when it has none. */
function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? "").hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * What a call does, for the notch: from its tool, its kind (`live-effects.ts`) and what it works
 * on as the live view's timeline names it (`target`: redacted, never a typed value). Opening says
 * the host (the page's own for a reload; back and forward name none, as the page they reach is not
 * known before it loads), clicking and typing the element as the agent described it (a key
 * pressed names no field). `undefined` for what the notch has no words for.
 */
export function doingOf(tool: string, kind: ActionKind, target: string, pageUrl?: string): OverlayDoing | undefined {
  if (tool === "browser_login") return { kind: "login", object: "" };
  if (tool === "browser_navigate_back") return { kind: "back", object: "" };
  if (tool === "browser_navigate_forward") return { kind: "forward", object: "" };
  if (kind === "navigate") return { kind: "open", object: hostOf(tool === "browser_navigate" ? target : pageUrl) };
  if (kind === "read") return { kind: "read", object: "" };
  if (kind === "click") return { kind: "click", object: target };
  if (kind === "type") return { kind: "type", object: tool === "browser_press_key" ? "" : target };
  return undefined;
}

/** Keep the full name on the badge and a compact session number on the arrow. */
export function cursorLabel(client: string): string {
  return (
    client
      .trim()
      .replace(/^Claude Code(?=$| \(\d+\)$)/, "Claude")
      .replace(/^Gemini CLI(?=$| \(\d+\)$)/, "Gemini")
      .replace(/ \((\d+)\)$/, " $1") || "Agent"
  );
}

interface Actor {
  key: string;
  /** The agent's name without the "(2)" that tells sessions apart. */
  base: string;
  /** The client's name: the notch names it next to the identity. */
  name: string;
  /** The cursor's pill: the short name. */
  label: string;
  color: string;
}

/** A mark the cursor made, as the live view gets it (`live-effects.ts`): a box, a click point, a field. */
export interface CursorMark {
  mark: Exclude<MarkKind, "download">;
  box?: OverlayBox;
  point?: Point;
  /** The page's scroll when the box was read, from the report of the same batch. */
  scroll?: Point;
}

export interface AgentCursorOptions {
  /** The client name of the session that launched the browser (its window title). */
  title: string;
  identity?: string;
  /** Preserve the original page label when browser drawing fails without presence. */
  plainLabel?: boolean;
  sleep?: (ms: number) => Promise<void>;
  /** The longest glide; 0 places the arrow without a glide. */
  maxGlideMs?: number;
  /** The language of the badge and the notch (`ui-strings.ts`); English without it. */
  locale?: UiLocale;
  /**
   * Whether a page runs no script now (an alert, confirm or prompt is open): the overlay leaves it
   * alone, or the call that answers the dialog would wait on its own page.
   */
  blocked?: (page: Page) => boolean;
  /** The identity's palette (`presence.ts`): the edge light's colors. Without it, the agent's color. */
  palette?: readonly [string, string, string];
  /**
   * The cursor Chrome draws (`BrowserDrawnCursor`) also puts the edge light in the page, and nothing
   * else of the overlay: `presence: balanced`.
   */
  light?: boolean;
  /**
   * A page of turno's own (the live view): the overlay never goes on it. Chrome's own pages and
   * extension pages are left alone without it (`ownPage`).
   */
  ownOrigin?: (origin: string) => boolean;
  /** Told each mark the cursor makes on a page (the live view draws it); `key` is the session. */
  onMark?: (page: Page, key: string, mark: CursorMark) => void;
  /** When the stroke that searches down to the target runs (`strokeMs`); without it, never. */
  stroke?: StrokeMode;
  /**
   * The notch in place of the badge (`presence` `visual` and `balanced`): it says what each call
   * does, a sign-in from the vault, the person's step and the rule that hands the browser back,
   * why a session looks stuck, a flow being recorded and a run that ended. Without it the cursor
   * sends the page nothing of these, and the host tells it none of them.
   */
  notch?: boolean;
  /**
   * Whether someone can see the cursor now, read when each call begins. Without it the cursor
   * always draws (`on`, and a browser with a window). A call that begins while it says no draws
   * nothing.
   */
  watched?: () => boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Chrome's own pages, its extensions' (the side panel) and DevTools: no overlay goes on them. */
const OWN_SCHEMES = new Set([
  "chrome:",
  "chrome-error:",
  "chrome-extension:",
  "chrome-search:",
  "chrome-untrusted:",
  "devtools:",
  "edge:",
  "view-source:",
]);

/** Whether `url` is a page the overlay leaves alone: one of Chrome's, or of turno's (`ownOrigin`). */
export function ownPage(url: string, ownOrigin?: (origin: string) => boolean): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return OWN_SCHEMES.has(u.protocol) || (ownOrigin?.(u.origin) ?? false);
}

/** Whether `page` is one the overlay leaves alone (`ownPage`); a page whose URL cannot be read is not. */
export function onOwnPage(page: Page, ownOrigin?: (origin: string) => boolean): boolean {
  try {
    return ownPage(page.url(), ownOrigin);
  } catch {
    return false;
  }
}

/** Lets a drawing step go on by itself: nothing waits for it, and a failure of it is not the call's. */
export function detach(step: Promise<unknown> | undefined): void {
  step?.catch(() => {});
}

/**
 * Shows or hides the layer the page already has, and nothing else: no words, no state, and no
 * layer built in a document that has none (the page navigated since it was drawn).
 */
async function shownOnly(page: Page, on: boolean): Promise<void> {
  if (page.isClosed()) return;
  await page
    .evaluate((on) => {
      const p = (window as unknown as Record<string, { visible: boolean; host: HTMLElement } | undefined>)
        .__turnoAgentCursor;
      if (!p) return;
      p.visible = on;
      p.host.style.setProperty("visibility", on ? "visible" : "hidden", "important");
    }, on)
    .catch(() => {});
}

/** The agent cursor of one running browser: its actors and what each page shows. */
export class AgentCursor {
  private readonly actors = new Map<string, Actor>();
  /** The session acting on each page now (set when a call begins on it). */
  private readonly owners = new WeakMap<Page, string>();
  /** Where each session's arrow is on each page, so a new document puts it back. */
  private readonly points = new WeakMap<Page, Map<string, Point>>();
  private readonly reports = new WeakMap<Page, OverlayReport>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxGlideMs: number;
  private lastKey = "";
  private paused = false;
  /** The pause is a person step's: the light and the notch say it is their turn. */
  private yours = false;
  /** The step the pause is for (its words cleaned by the host), and how long after the person's input it ends. */
  private turn: OverlayTurn | undefined;
  private idleMs: number | undefined;
  /** The session that looks stuck now, as the step timeline says (`live-timeline.ts`), and why. */
  private stuck: string | undefined;
  private why: { target: string; count: number } | undefined;
  /** Each session's run: the calls that ended, since when, and the last; a pause of 20 s starts another, as in the live view. */
  private readonly runs = new Map<string, { steps: number; since: number; last: number }>();
  /** The sessions that record a flow, and the steps kept so far. */
  private readonly recording = new Map<string, number>();
  /** The sessions whose call in flight began with no one watching: they draw nothing. */
  private readonly quiet = new Set<string>();
  /** The sessions with a call in flight on this browser, whatever their page. */
  private readonly busy = new Set<string>();
  /**
   * The sessions whose call in flight is a step of a batch, a replay or an act run: no stroke. The
   * batch's own call begins first, as no step, and its steps then add the key.
   */
  private readonly steps = new Set<string>();
  /** The document of each page that a stroke ran on (its `doc`). */
  private readonly stroked = new WeakMap<Page, number>();
  /** The sessions inside a sign-in from the vault: each of its steps says so, until it ends. */
  private readonly signingIn = new Map<string, { since: number; passkey: boolean }>();
  /** The pages the overlay has been on, so a call starting elsewhere updates their notch. */
  private readonly pages = new Set<Page>();
  /** The badge's words, the notch's, and the name of an agent that sent none. */
  private readonly text: OverlayText & { agent: string; notch: NotchText };

  constructor(private readonly options: AgentCursorOptions) {
    this.sleep = options.sleep ?? defaultSleep;
    this.maxGlideMs = options.maxGlideMs ?? MAX_GLIDE_MS;
    this.text = uiStrings(options.locale).cursor;
  }

  /** Whether this cursor shows the notch (`AgentCursorOptions.notch`): the host tells it the notch's facts only then. */
  get notch(): boolean {
    return this.options.notch === true;
  }

  /**
   * The actor of a session, with its label and color, made on first use. `client` is the name
   * of the session's own agent when the call said it (mcpd, or a shared host's connection);
   * without it the session takes the launching client's name, with "(2)" and up after the first.
   */
  actor(key: string, client?: string): Actor {
    let a = this.actors.get(key);
    if (a) return a;
    const n = this.actors.size;
    const raw = client || this.options.title;
    const base =
      this.options.plainLabel && /^turno-browser-do$/i.test(raw.trim())
        ? raw.trim()
        : agentName(raw) || this.text.agent;
    const same = [...this.actors.values()].filter((o) => o.base === base).length;
    const name = same === 0 ? base : `${base} (${same + 1})`;
    a = {
      key,
      base,
      name,
      label: this.options.plainLabel
        ? this.options.identity
          ? `${name} · ${this.options.identity}`
          : name
        : cursorLabel(name),
      color: CURSOR_COLORS[n % CURSOR_COLORS.length]!,
    };
    this.actors.set(key, a);
    return a;
  }

  /** The session acting on this page now, or the last one that acted anywhere. */
  ownerOf(page: Page): string {
    return this.owners.get(page) ?? this.lastKey;
  }

  /** Whether the call of this session began with no one watching: it draws nothing. */
  protected isQuiet(key: string): boolean {
    return this.quiet.has(key);
  }

  /** Whether the call acting on this page draws now: not one that began with no one watching. */
  draws(page: Page): boolean {
    return !this.isQuiet(this.ownerOf(page));
  }

  /** Where the session's arrow is on this page, if it has been there. */
  pointOf(page: Page, key: string = this.ownerOf(page)): Point | undefined {
    return this.points.get(page)?.get(key);
  }

  /** The viewport and motion preference the page last reported. */
  reportOf(page: Page): OverlayReport | undefined {
    return this.reports.get(page);
  }

  /** Whether the overlay is in `page` already (it has answered a batch). */
  protected hasOverlay(page: Page): boolean {
    return this.reports.has(page);
  }

  /**
   * Sends commands to the page's overlay, with the actor and the arrow's last place first, so a
   * document the overlay has not been on yet shows the same thing. Never throws: a page that
   * closed or navigated away just misses one frame.
   */
  async send(
    page: Page,
    commands: OverlayCommand[],
    key: string = this.ownerOf(page),
  ): Promise<OverlayReport | undefined> {
    if (page.isClosed() || this.options.blocked?.(page) || this.isQuiet(key)) return undefined;
    // The direct session's key is "" (`DIRECT_SESSION`): every key, that one too, is an actor.
    const a = this.actor(key);
    const at = this.pointOf(page, key);
    const prelude = this.notch ? this.notchPrelude(key, a, at) : this.badgePrelude(key, a, at);
    try {
      if (onOwnPage(page, this.options.ownOrigin)) return undefined;
      const report = await page.evaluate(cursorOverlay, [...prelude, ...commands]);
      this.reports.set(page, report);
      this.pages.add(page);
      return report;
    } catch {
      return undefined;
    }
  }

  protected remember(page: Page, key: string, point: Point): void {
    let m = this.points.get(page);
    if (!m) {
      m = new Map();
      this.points.set(page, m);
    }
    m.set(key, point);
  }

  /** The words, the actor and the state every batch starts with, for the badge. */
  private badgePrelude(key: string, a: Actor, at: Point | undefined): OverlayCommand[] {
    const { working, workingAs, paused, yourTurn, stuck } = this.text;
    const prelude: OverlayCommand[] = [
      { op: "text", text: { working, workingAs, paused, yourTurn, stuck } },
      {
        op: "actor",
        key,
        label: a.label,
        name: a.name,
        color: a.color,
        ...(this.options.plainLabel ? { plain: true } : {}),
      },
      ...(this.options.palette ? [{ op: "light" as const, colors: this.options.palette }] : []),
    ];
    if (at) prelude.push({ op: "move", key, x: at.x, y: at.y, ms: 0 });
    prelude.push(
      { op: "paused", on: this.paused, yours: this.yours },
      { op: "stuck", on: this.stuck === key },
      { op: "others", n: this.othersThan(key) },
    );
    return prelude;
  }

  /** The same for the notch: its words, the identity it names, the person's step, why it looks stuck, the flow and the run. */
  private notchPrelude(key: string, a: Actor, at: Point | undefined): OverlayCommand[] {
    const { identity } = this.options;
    const prelude: OverlayCommand[] = [
      { op: "notch", text: this.text.notch },
      { op: "actor", key, label: a.label, name: a.name, color: a.color, ...(identity ? { identity } : {}) },
      ...(this.options.palette ? [{ op: "light" as const, colors: this.options.palette }] : []),
    ];
    if (at) prelude.push({ op: "move", key, x: at.x, y: at.y, ms: 0 });
    prelude.push(
      {
        op: "paused",
        on: this.paused,
        yours: this.yours,
        ...(this.turn ? { turn: this.turn } : {}),
        ...(this.idleMs ? { idleMs: this.idleMs } : {}),
      },
      { op: "stuck", on: this.stuck === key, ...(this.stuck === key && this.why ? { why: this.why } : {}) },
      { op: "others", n: this.othersThan(key) },
      { op: "rec", ...(this.recording.has(key) ? { steps: this.recording.get(key) } : {}) },
    );
    const run = this.runs.get(key);
    if (run?.steps) prelude.push({ op: "run", steps: run.steps, ms: run.last - run.since });
    return prelude;
  }

  /** How many sessions other than `key` have a call in flight on this browser: the badge's or the notch's "+N". */
  private othersThan(key: string): number {
    return this.busy.size - (this.busy.has(key) ? 1 : 0);
  }

  /** Tells the other pages the overlay is on how many sessions are at work now. */
  private recount(except: Page | undefined): void {
    for (const page of this.pages) {
      if (page.isClosed()) {
        this.pages.delete(page);
        continue;
      }
      if (page === except) continue;
      const owner = this.ownerOf(page);
      detach(this.send(page, [], owner));
    }
  }

  /**
   * A call of session `key` begins on this page: the light and the notch come on. `client` names the
   * session's own agent when the call said it; `step`: the call is a step of a batch, a replay or
   * an act run; `doing`: what the call does, for the notch.
   */
  async begin(page: Page | undefined, key: string, client?: string, step = false, doing?: OverlayDoing): Promise<void> {
    this.actor(key, client);
    this.busy.add(key);
    if (step) this.steps.add(key);
    else this.steps.delete(key);
    if (this.notch) {
      const now = Date.now();
      const run = this.runs.get(key);
      if (!run || now - run.last > RUN_IDLE_MS) this.runs.set(key, { steps: 0, since: now, last: now });
    }
    // Read at every call, so a viewer that connects mid-session gets the cursor from the next call on.
    const draws = this.options.watched?.() !== false;
    if (draws) this.quiet.delete(key);
    else this.quiet.add(key);
    // The sessions that do draw hear that this one is at work; a page of one that does not stays as it is.
    this.recount(page);
    if (!page) return;
    this.owners.set(page, key);
    this.lastKey = key;
    const sign = this.signing(key);
    const d = !this.notch
      ? undefined
      : sign
        ? { kind: "login" as const, object: sign.passkey ? "passkey" : "" }
        : doing;
    if (draws) await this.send(page, [{ op: "busy", key, on: true, ...(d ? { doing: d } : {}) }], key);
  }

  /**
   * A sign-in from the vault (`browser_login`) begins or ends for session `key`: while it runs, the
   * notch says so on every step it takes, and the agent never gets the values it fills. `passkey`:
   * it signs in with a passkey. A sign-in that never settles holds the light `SIGN_IN_HOLD_MS` at most.
   * The state changes at once; the drawing goes on its own, so the sign-in never waits on the page's
   * renderer, and a drawing that fails is logged and the sign-in goes on.
   */
  signIn(page: Page | undefined, key: string, on: boolean, client?: string, passkey = false): void {
    if (!this.notch) return;
    let drawn: Promise<void>;
    if (on) {
      this.signingIn.set(key, { since: Date.now(), passkey });
      drawn = this.begin(page, key, client);
    } else {
      this.signingIn.delete(key);
      drawn = this.end(page, key);
    }
    drawn.catch((err: unknown) => {
      process.stderr.write(`turno-browser-mcp: the sign-in notch did not draw: ${String(err)}\n`);
    });
  }

  /** The sign-in session `key` is in, unless it has held longer than `SIGN_IN_HOLD_MS`. */
  private signing(key: string): { since: number; passkey: boolean } | undefined {
    const s = this.signingIn.get(key);
    if (s && Date.now() - s.since > SIGN_IN_HOLD_MS) this.signingIn.delete(key);
    return this.signingIn.get(key);
  }

  /** Session `key` ended: what the cursor kept for it goes. */
  forget(key: string): void {
    this.signingIn.delete(key);
    this.runs.delete(key);
    this.recording.delete(key);
  }

  /** The call ended (on this page, which may be a new one): the agent thinks, then the light fades. */
  async end(page: Page | undefined, key: string, failed = false): Promise<void> {
    // A step of a sign-in: the sign-in goes on.
    if (this.signing(key)) return;
    this.busy.delete(key);
    const run = this.runs.get(key);
    if (run) {
      run.steps++;
      run.last = Date.now();
    }
    this.recount(page);
    if (!page) return;
    this.owners.set(page, key);
    // A call that began with no one watching drew nothing to take down.
    if (this.isQuiet(key)) return;
    await this.send(page, [{ op: "busy", key, on: false, ...(failed ? { failed } : {}) }], key);
  }

  /** How long the arrow of the session acting on this page takes to `to` (`glideMs`). */
  glideFor(page: Page, to: Point): number {
    return this.reports.get(page)?.reducedMotion ? 0 : glideMs(this.pointOf(page), to, this.maxGlideMs);
  }

  /**
   * How long the stroke runs for an action on this page whose arrow glides `glide` ms (`strokeMs`),
   * and the document is marked stroked as soon as one is due, so a second action of the same call
   * does not stroke it again before the page has answered (`unstroke` takes the mark back).
   */
  strokeFor(page: Page, glide: number, followed = false): number {
    const report = this.reports.get(page);
    const step = this.steps.has(this.ownerOf(page));
    const doc = report?.state.doc ?? -1;
    const first = this.stroked.get(page) !== doc;
    const reduced = report?.reducedMotion ?? false;
    const ms = strokeMs(this.options.stroke, { glide, reduced, step, first, followed });
    if (ms > 0) this.stroked.set(page, doc);
    return ms;
  }

  /** Takes back the mark of `strokeFor` when the action failed before its stroke went. */
  unstroke(page: Page): void {
    this.stroked.delete(page);
  }

  /**
   * Glides the arrow to `to` and waits for it to arrive. With `seek`, the stroke searches down to
   * its box meanwhile: in the same batch, so the page looks for the blocks only once that batch
   * has answered and the wait has begun. False when it did not glide (and sent no stroke): no
   * arrow, reduced motion, or no glide at all.
   */
  async glideTo(page: Page, to: Point, seek?: Seek): Promise<boolean> {
    if (!this.draws(page)) return false;
    const key = this.ownerOf(page);
    const ms = this.glideFor(page, to);
    const from = this.pointOf(page);
    const stroke: OverlayCommand[] =
      seek && ms > 0 ? [{ op: "stroke", key, ...seek, from: from ?? { x: -40, y: -40 } }] : [];
    // Sent from the last place (the batch's prelude puts the arrow there), then remembered.
    await this.send(page, [{ op: "move", key, x: to.x, y: to.y, ms }, ...stroke], key);
    this.remember(page, key, to);
    if (ms > 0) await this.sleep(ms);
    return ms > 0;
  }

  /** Moves the arrow along with a pointer path someone else plays (humanize): a short ease per step. */
  async track(page: Page, to: Point, seek?: Seek): Promise<void> {
    if (!this.draws(page)) return;
    const key = this.ownerOf(page);
    // Remembered first: the steps are sent without waiting, so the next step's batch must not
    // put the arrow back where this one started.
    this.remember(page, key, to);
    await this.send(
      page,
      [{ op: "move", key, x: to.x, y: to.y, ms: 40 }, ...(seek ? [{ op: "stroke" as const, key, ...seek }] : [])],
      key,
    );
  }

  /** Puts the arrow at `to` without a glide. */
  async place(page: Page, to: Point): Promise<void> {
    if (!this.draws(page)) return;
    const key = this.ownerOf(page);
    await this.send(page, [{ op: "move", key, x: to.x, y: to.y, ms: 0 }], key);
    this.remember(page, key, to);
  }

  /** Tells `onMark`, with the scroll the page reported in the same batch. */
  private marked(page: Page, key: string, mark: CursorMark, report: OverlayReport | undefined): void {
    if (!this.options.onMark) return;
    this.options.onMark(page, key, report?.scroll ? { ...mark, scroll: report.scroll } : mark);
  }

  /** The stroke alone, searching down to its box (`agent-cursor-overlay.ts`). */
  async seek(page: Page, seek: Seek): Promise<void> {
    if (this.draws(page)) await this.send(page, [{ op: "stroke", key: this.ownerOf(page), ...seek }]);
  }

  /**
   * Rings the target of an action of this kind (null takes the ring away). `after`: it waits for
   * a stroke to land on it, at most that many ms.
   */
  async ring(page: Page, box: OverlayBox | null, kind?: "click" | "hover" | "type" | "drag", after = 0): Promise<void> {
    if (!this.draws(page)) return;
    const key = this.ownerOf(page);
    const ring = { op: "ring" as const, key, box, ...(kind ? { kind } : {}), ...(after > 0 ? { after } : {}) };
    const report = await this.send(page, [ring], key);
    if (box) this.marked(page, key, { mark: kind === "drag" ? "drag" : "box", box }, report);
  }

  async ripple(page: Page, at: Point, trail?: OverlayBox): Promise<void> {
    if (!this.draws(page)) return;
    const key = this.ownerOf(page);
    const report = await this.send(page, [{ op: "ripple", key, x: at.x, y: at.y, ...(trail ? { trail } : {}) }], key);
    this.marked(page, key, { mark: "click", point: at }, report);
  }

  async typing(page: Page, box: OverlayBox | null): Promise<void> {
    if (!this.draws(page)) return;
    const key = this.ownerOf(page);
    const report = await this.send(page, [{ op: "typing", key, box }], key);
    if (box) this.marked(page, key, { mark: "type", box }, report);
  }

  /**
   * A pause: every page says the person has the browser. `cue` is the person step it is for, when
   * it is one: then it is their turn (the Chrome-drawn cursor also marks the step's target);
   * without it they took the controls. `hold.text`: the step's words, cleaned; `hold.idleMs`: the
   * pause ends that long after the person's last input (an automatic pause, `live.ts`).
   */
  async setPaused(
    pages: readonly Page[],
    on: boolean,
    cue?: HumanCue,
    hold: { text?: string; idleMs?: number } = {},
  ): Promise<void> {
    this.paused = on;
    this.yours = on && cue !== undefined;
    this.turn = this.notch && this.yours && cue ? { kind: cue.kind, text: hold.text ?? "" } : undefined;
    this.idleMs = this.notch && on && !this.yours ? hold.idleMs : undefined;
    await Promise.all(pages.map((page) => this.send(page, [])));
  }

  /**
   * The session that looks stuck now (`undefined`: none). Every page of the session that was and of
   * the one that is says so: their light and notch.
   */
  async setStuck(key: string | undefined, why?: { target: string; count: number }): Promise<void> {
    const was = this.stuck;
    const told = this.why;
    // The direct session's key is "" (`DIRECT_SESSION`).
    this.why = this.notch && key !== undefined ? why : undefined;
    if (was === key && told?.count === this.why?.count && told?.target === this.why?.target) return;
    this.stuck = key;
    const pages = [...this.pages].filter((page) => {
      if (page.isClosed()) return false;
      const owner = this.ownerOf(page);
      return owner === was || owner === key;
    });
    await Promise.all(pages.map((page) => this.send(page, [], this.ownerOf(page))));
  }

  /** Session `key` records a flow with `steps` kept so far, or (`undefined`) does not. */
  async setRecording(key: string, steps: number | undefined): Promise<void> {
    if (!this.notch || this.recording.get(key) === steps) return;
    if (steps === undefined) this.recording.delete(key);
    else this.recording.set(key, steps);
    const pages = [...this.pages].filter((page) => !page.isClosed() && this.ownerOf(page) === key);
    await Promise.all(pages.map((page) => this.send(page, [], key)));
  }

  /** Runs `fn` with the page's overlay hidden: the model's screenshot shows the page alone. */
  async hiddenDuring<T>(page: Page | undefined, fn: () => Promise<T>): Promise<T> {
    if (!page || !this.reports.has(page)) return await fn();
    // A page drawn while someone watched may still show the light (thinking lasts 20 s) after the
    // viewer left: it is hidden for the shot all the same, and nothing else reaches it.
    const quiet = !this.draws(page);
    // As `send` does: a page a dialog holds (its renderer would not answer) or one of the browser's
    // own is left alone.
    const untouched = () => this.options.blocked?.(page) === true || onOwnPage(page, this.options.ownOrigin);
    const shown = async (on: boolean) => {
      if (!quiet) await this.send(page, [{ op: "visible", on }]);
      else if (!untouched()) await shownOnly(page, on);
    };
    await shown(false);
    try {
      return await fn();
    } finally {
      await shown(true);
    }
  }
}

type Handle = (context: object, params: unknown, response: unknown, signal?: AbortSignal) => Promise<unknown>;
interface HandledTool extends UpstreamTool {
  handle: Handle;
}
type TargetResult = { locator: Locator; [key: string]: unknown };
type Options = Record<string, unknown> | undefined;

/** How long the cursor waits for an element's box before it lets the action run without it. */
const BOX_TIMEOUT_MS = 500;

/** The kind of mark an action leaves. */
type Kind = "click" | "hover" | "type" | "drag";

/** The locator methods the input tools call, and the mark each leaves. */
const LOCATOR_KINDS: Record<string, Kind> = {
  click: "click",
  dblclick: "click",
  tap: "click",
  check: "click",
  uncheck: "click",
  setChecked: "click",
  selectOption: "click",
  hover: "hover",
  fill: "type",
  pressSequentially: "type",
  press: "type",
  dragTo: "drag",
};

/**
 * The input tools' view of a tab that moves the agent cursor: each locator action glides the
 * arrow to its target first, and the coordinate tools' mouse does the same. With humanize on
 * (`humanized`), the pointer path humanize plays goes through this view's mouse, so the arrow
 * follows it step by step instead of gliding on its own.
 */
export class CursorInput {
  /** One view per page, so humanize, which keys its pointer state by page, sees the same one. */
  private readonly views = new WeakMap<Page, Page>();
  /** The last element marked on each page: where keys typed through the keyboard go. */
  private readonly marked = new WeakMap<Page, OverlayBox>();
  private readonly typingTimers = new WeakMap<Page, NodeJS.Timeout>();
  /** Pages where humanize moved the pointer since the last action: the arrow is already there. */
  private readonly moved = new WeakSet<Page>();
  /** A planned path already sent its stroke with the first step. */
  private readonly started = new WeakSet<Page>();

  /** Whether humanize plays pointer paths now: a call may ask for another level than the identity's. */
  private readonly humanized: () => boolean;

  constructor(
    readonly cursor: AgentCursor,
    humanized: boolean | (() => boolean),
  ) {
    this.humanized = typeof humanized === "function" ? humanized : () => humanized;
  }

  private async boxOf(locator: Locator, timeout: number = BOX_TIMEOUT_MS): Promise<OverlayBox | null> {
    try {
      const box = await locator.boundingBox({ timeout });
      return box && box.width > 0 && box.height > 0 ? box : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether humanize just played a pointer path on this page (and forgets it): then the arrow
   * followed it there, and the action gets no glide of its own. When humanize went straight to
   * the action (no box to aim at), the arrow glides as without humanize.
   */
  private followed(page: Page): boolean {
    if (!this.humanized() || !this.moved.has(page)) return false;
    this.moved.delete(page);
    return true;
  }

  /** Marks the target of an action, runs it, and leaves the mark of its kind. */
  private async act<T>(page: Page, locator: Locator, kind: Kind, run: () => Promise<T>, to?: Locator): Promise<T> {
    const c = this.cursor;
    if (!c.draws(page)) {
      // No one watches: nothing to measure and nothing to draw, the action runs as it is.
      this.moved.delete(page);
      this.started.delete(page);
      return await run();
    }
    const followed = this.followed(page);
    const started = this.started.delete(page);
    let trail = started;
    let late: Seek | undefined;
    let box = await this.boxOf(locator);
    const view = c.reportOf(page) ?? (await c.send(page, []));
    if (box && view && !inView(box, view)) box = null; // Playwright scrolls it in: mark it after
    if (box) {
      this.marked.set(page, box);
      const center = centerOf(box);
      // The stroke starts with the glide, and the ring shows as it lands (at most 200 ms after it
      // ends); an arrow that followed humanize's path had its wait already.
      const ms = started ? 0 : c.strokeFor(page, followed ? 0 : c.glideFor(page, center), followed);
      trail ||= ms > 0;
      detach(c.ring(page, box, kind, ms > 0 ? ms + 200 : 0));
      // The document the stroke is for: a click that loads another page leaves it, and that page drops it.
      const doc = c.reportOf(page)?.state.doc;
      const seek = ms > 0 ? { box, ms, ...(doc ? { doc } : {}) } : undefined;
      // Without a glide or planned path, send the stroke after input.
      if (followed || !(await c.glideTo(page, center, seek))) late = seek;
      if (kind === "type") detach(c.typing(page, box));
    }
    try {
      // A failed action leaves the page's stroke to the next one.
      const result = await run().catch((e: unknown) => {
        if (late || started) c.unstroke(page);
        throw e;
      });
      if (late) detach(c.seek(page, late));
      if (box && kind === "click" && !followed) detach(c.ripple(page, centerOf(box), trail ? box : undefined));
      if (kind === "drag" && to) {
        const end = await this.boxOf(to, 200);
        if (end) {
          detach(c.ring(page, end, "drag"));
          await c.place(page, centerOf(end));
        }
      } else if (!box || (kind === "click" && followed)) {
        // Marked after: the element came into view during the action, or humanize moved there.
        const after = box ?? (await this.boxOf(locator, 200));
        const center = after ? centerOf(after) : undefined;
        const at = followed ? (c.pointOf(page) ?? center) : center;
        if (after && !box) {
          this.marked.set(page, after);
          detach(c.ring(page, after, kind));
        }
        if (at) {
          if (!followed) await c.place(page, at);
          if (kind === "click") detach(c.ripple(page, at, trail && box ? box : undefined));
        }
      }
      return result;
    } finally {
      if (kind === "type") detach(c.typing(page, null));
    }
  }

  /** The cursor view of one of the page's locators. */
  wrapLocator(locator: Locator, page: Page): Locator {
    const original = locator as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const overrides: Record<string, unknown> = {};
    for (const [method, kind] of Object.entries(LOCATOR_KINDS)) {
      overrides[method] = (...args: unknown[]) => {
        const to = method === "dragTo" ? (args[0] as Locator) : undefined;
        return this.act(page, locator, kind, () => original[method]!.apply(locator, args), to);
      };
    }
    return override(locator, overrides);
  }

  /** The cursor view of the page's mouse (the coordinate tools, and humanize's pointer path). */
  private wrapMouse(page: Page): Page["mouse"] {
    const mouse = page.mouse;
    const c = this.cursor;
    const wrapped = override(mouse, {
      move: async (x: number, y: number, options?: { steps?: number }) => {
        if (!c.draws(page)) return await mouse.move(x, y, options);
        if (this.humanized()) {
          // A step of humanize's pointer path: the arrow follows it.
          this.moved.add(page);
          const plan = pointerPlans.get(wrapped);
          pointerPlans.delete(wrapped);
          const ms = plan ? c.strokeFor(page, 0, true) : 0;
          if (plan) this.started.delete(page);
          if (ms) this.started.add(page);
          detach(c.track(page, { x, y }, plan && ms ? { ...plan, ms } : undefined));
        } else await c.glideTo(page, { x, y });
        await mouse.move(x, y, options);
      },
      click: async (x: number, y: number, options?: Options) => {
        if (!c.draws(page)) return await mouse.click(x, y, options);
        if (!this.followed(page)) await c.glideTo(page, { x, y });
        detach(c.ripple(page, { x, y }));
        await mouse.click(x, y, options);
      },
      dblclick: async (x: number, y: number, options?: Options) => {
        if (!c.draws(page)) return await mouse.dblclick(x, y, options);
        if (!this.followed(page)) await c.glideTo(page, { x, y });
        detach(c.ripple(page, { x, y }));
        await mouse.dblclick(x, y, options);
      },
      down: async (options?: Options) => {
        const at = c.draws(page) ? c.pointOf(page) : undefined;
        if (at) detach(c.ripple(page, at));
        await mouse.down(options);
      },
    });
    return wrapped;
  }

  /** Keys typed through the keyboard (humanize's typing, browser_press_key): a typing bubble a moment. */
  private keys(page: Page): void {
    const box = this.marked.get(page);
    if (!box || !this.cursor.draws(page)) return;
    const old = this.typingTimers.get(page);
    if (old) clearTimeout(old);
    else detach(this.cursor.typing(page, box));
    const timer = setTimeout(() => {
      this.typingTimers.delete(page);
      detach(this.cursor.typing(page, null));
    }, 900);
    timer.unref?.();
    this.typingTimers.set(page, timer);
  }

  /** The cursor view of the page's keyboard. */
  private wrapKeyboard(page: Page): Page["keyboard"] {
    const keyboard = page.keyboard;
    return override(keyboard, {
      press: async (key: string, options?: Options) => {
        this.keys(page);
        await keyboard.press(key, options);
      },
      type: async (text: string, options?: Options) => {
        this.keys(page);
        await keyboard.type(text, options);
      },
      insertText: async (text: string) => {
        this.keys(page);
        await keyboard.insertText(text);
      },
    });
  }

  /** The cursor view of the page itself: the same object for every call on that page. */
  private viewOf(page: Page): Page {
    let v = this.views.get(page);
    if (!v) {
      v = override(page, { mouse: this.wrapMouse(page), keyboard: this.wrapKeyboard(page) });
      this.views.set(page, v);
    }
    return v;
  }

  /** A view of one of upstream's tabs whose locators and mouse move the agent cursor. */
  wrapTab<T extends object>(tab: T): T {
    const page = (tab as unknown as { page: Page }).page;
    const t = tab as unknown as {
      targetLocator(params: unknown): Promise<TargetResult>;
      targetLocators(params: unknown): Promise<TargetResult[]>;
    };
    return override(tab, {
      page: this.viewOf(page),
      targetLocator: async (params: unknown) => {
        const r = await t.targetLocator(params);
        return { ...r, locator: this.wrapLocator(r.locator, page) };
      },
      targetLocators: async (params: unknown) =>
        (await t.targetLocators(params)).map((r) => ({ ...r, locator: this.wrapLocator(r.locator, page) })),
    });
  }

  /** A view of upstream's per-session `Context` whose `ensureTab` hands out cursor tabs. */
  wrapContext<T extends object>(context: T): T {
    const c = context as unknown as { ensureTab(...args: unknown[]): Promise<object> };
    return override(context, {
      ensureTab: async (...args: unknown[]) => this.wrapTab(await c.ensureTab(...args)),
    });
  }
}

/**
 * The stock tools of one browser, with the input tools running on cursor tabs. It goes over
 * `humanizeTools` (applied to its result): the outer wrapper's view is the one next to the page,
 * so humanize's pointer path runs through the cursor's mouse. Schemas and every other tool are
 * upstream's own objects.
 */
export function cursorTools<T extends UpstreamTool>(tools: readonly T[], input: CursorInput): T[] {
  return tools.map((tool) => {
    if (!HUMANIZED_TOOLS.has(tool.schema.name)) return tool;
    const handled = tool as unknown as HandledTool;
    const handle: Handle = (context, params, response, signal) =>
      handled.handle(input.wrapContext(context), params, response, signal);
    return { ...tool, handle };
  });
}
