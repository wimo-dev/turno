/**
 * The agent cursor's page side: one function the host evaluates in a page with a batch of
 * commands (`agent-cursor.ts`). It runs in Playwright's utility world (patchright's
 * `page.evaluate` default), so the state it keeps on `window` is out of the page's own scripts'
 * reach, and it must stay self-contained: it is sent to the page as source, without imports.
 *
 * What it draws lives in a closed shadow root on one host element under `<html>` (never in
 * `<body>`, so `document.body.innerText` never holds it). The host is `aria-hidden` and `inert`
 * (out of the accessibility tree, so out of every snapshot), `pointer-events: none` (never a
 * target of a click or of `elementFromPoint`, so Playwright's hit test and "covered" check see
 * through it) and `position: fixed` with `contain: strict` (no layout, no scroll of its own).
 * It builds nodes with `createElement` and styles them through the CSSOM, so a page's Trusted
 * Types or style CSP does not stop it.
 *
 * While an agent works, light runs around the edge of the window in the identity's colors (`light`):
 * a conic gradient turned by the Web Animations API, once every 11 s, seen only through a soft band
 * at the edge. No `@property` (ignored in a shadow tree, and visible to the page on the document).
 * With reduced motion it stands still.
 *
 * When an action arrives, a short line of light follows all crossed blocks on the pointer path
 * and lands on the target (`stroke`).
 * It animates opacity and transform alone.
 *
 * With `notch` (presence `visual` and `balanced`) a notch says whose turn it is in place of the
 * badge: one element that hangs from the top edge and changes shape with the state. It sits where
 * it covers the fewest things the page lets a person press, as near the middle as it gets, and
 * slides beside the current target when that is under it. Where the whole top band is pressable, a
 * notch wider than its orb hangs from the bottom edge instead. Without it, nothing of the notch is
 * built: no element, no style, no listener.
 */

/** A rectangle in viewport CSS pixels. */
export interface OverlayBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The badge's words, in the person's language (`ui-strings.ts`). `{name}`: the agent's name. */
export interface OverlayText {
  working: string;
  workingAs: string;
  /** The person has the browser (a live view pause). */
  paused: string;
  /** A step waits for the person. */
  yourTurn: string;
  /** The session's same call on the same target failed again and again (`live-timeline.ts`). */
  stuck: string;
}

/** The notch's words, in the person's language (`ui-strings.ts`). */
export interface NotchText {
  /** No call runs, and one ended a moment ago. */
  thinking: string;
  /** What a call does (`OverlayDoing`). */
  opening: string;
  back: string;
  forward: string;
  reading: string;
  clicking: string;
  typing: string;
  signingIn: string;
  neverSees: string;
  neverSeesPasskey: string;
  /** The person has the browser: their own pause, or their input while the agent worked. */
  paused: string;
  /** The server's rule for handing it back: `{s}` seconds after their last input, or when they hand it back. */
  goesOn: string;
  waits: string;
  /** A step waits for the person, by its kind; after a last click, when the agent goes on. */
  turns: Record<OverlayTurn["kind"], string>;
  clickHint: string;
  /** The session's same call on the same target failed again and again (`live-timeline.ts`); `{n}`: how many times. */
  stuck: string;
  stuckWhy: string;
  /** A flow being recorded; the run that ended (`{s}`: its seconds); `{n}` steps, or one. */
  recording: string;
  done: string;
  seconds: string;
  steps: string;
  oneStep: string;
}

/** The step a pause is for (`HumanCue`): its kind and what it asks, redacted and clipped by the host. */
export interface OverlayTurn {
  kind: "step" | "last-click" | "passkey" | "captcha";
  text: string;
}

/**
 * What a call does, as the notch says it: opening a page (`object`: its host), going back or
 * forward, reading the page, clicking or typing into an element (`object`: its name, as the agent
 * described it), or signing in from the vault, whose values the agent never gets (`object`:
 * "passkey" for a passkey).
 */
export interface OverlayDoing {
  kind: "open" | "back" | "forward" | "read" | "click" | "type" | "login";
  object: string;
}

/** One instruction for the overlay. `key` names a cursor (one per agent session). */
export type OverlayCommand =
  | { op: "text"; text: OverlayText }
  /**
   * The notch in place of the badge, and its words: a batch of a cursor that has it starts with
   * this in place of `text`.
   */
  | { op: "notch"; text: NotchText }
  /** The identity's palette (`presence.ts`): the edge light's three colors. */
  | { op: "light"; colors: readonly [string, string, string] }
  /** The light alone, with no arrow, badge or marks (`presence: balanced`, where Chrome draws the marks); the notch keeps its orb. */
  | { op: "only"; on: boolean }
  /** `identity`: the identity the browser is, which the notch names (sent with the notch only). */
  | {
      op: "actor";
      mark?: string | undefined;
      key: string;
      label: string;
      name: string;
      color: string;
      identity?: string;
    }
  | { op: "move"; key: string; x: number; y: number; ms: number }
  /**
   * `kind`: the action the element is the target of; the Chrome-drawn cursor colors its box by it.
   * `after`: the ring waits for the stroke to land on it, at most this many ms.
   */
  | { op: "ring"; key: string; box: OverlayBox | null; kind?: "click" | "hover" | "type" | "drag"; after?: number }
  /**
   * The stroke that searches down to `box`, over `ms` (`strokeOver`). Reduced motion skips it, and
   * so does a document other than `doc` (the page loaded another one since the box was read).
   */
  | { op: "stroke"; from?: { x: number; y: number }; key: string; box: OverlayBox; ms: number; doc?: number }
  | { op: "ripple"; trail?: OverlayBox; key: string; x: number; y: number }
  | { op: "typing"; key: string; box: OverlayBox | null }
  /** `failed`: the call that ended failed (the Chrome-drawn cursor shows its box in red a moment). */
  | { op: "busy"; key: string; on: boolean; failed?: boolean; doing?: OverlayDoing }
  /** How many other sessions have a call in flight on this browser, on any page: the badge's or the notch's "+N". */
  | { op: "others"; n: number }
  /**
   * The browser waits for the person: `yours` for a step that needs them, else they took the
   * controls. For the notch, `turn`: the step it is for; `idleMs`: it hands back that long after
   * the person's last input.
   */
  | { op: "paused"; on: boolean; yours?: boolean; turn?: OverlayTurn; idleMs?: number }
  /**
   * The batch's session looks stuck: red, still, pulsing slowly, until one of its calls works. For
   * the notch, `why`: the call's target and how many times it failed in a row, as the timeline names them.
   */
  | { op: "stuck"; on: boolean; why?: { target: string; count: number } }
  /** For the notch, the session's run so far: the calls it made and how long since the first began. */
  | { op: "run"; steps: number; ms: number }
  /** For the notch, the session records a flow (`steps` kept so far), or does not. */
  | { op: "rec"; steps?: number }
  | { op: "visible"; on: boolean }
  | { op: "remove" };

/** What a batch reports back: the motion preference and the viewport, for the host's glide. */
export interface OverlayReport {
  reducedMotion: boolean;
  width: number;
  height: number;
  /** The page's scroll, in CSS pixels: the live view places the marks by it. */
  scroll?: { x: number; y: number };
  /** What the overlay shows now; tests read it, since its DOM is behind a closed shadow root. */
  state: {
    connected: boolean;
    visible: boolean;
    busy: boolean;
    paused: boolean;
    /** The pause is a step that waits for the person. */
    yours: boolean;
    stuck: boolean;
    /** No call runs, and one ended a moment ago: the agent is thinking. */
    thinking: boolean;
    /** What the badge says; with the notch, what the notch says, its parts joined with " · " ("" for the bare orb). */
    badge: string;
    /**
     * Where the notch is, with one: `left` and `width` in CSS pixels where it settles (it slides
     * there), `low` when it hangs from the bottom edge, `solo` when it is the bare orb.
     */
    notch?: { left: number; width: number; low: boolean; solo: boolean };
    /** The edge light's colors now, and whether it turns. */
    light: string[];
    turning: boolean;
    /** The light is all it shows (`only`). */
    lightOnly: boolean;
    /** `moves`: how many times the arrow was sent somewhere; `pill`: the side its label is on. */
    cursors: { key: string; label: string; x: number; y: number; moves: number; pill: "right" | "left" }[];
    /** The sessions whose typing bubble shows. */
    typing: string[];
    /** The document, by its time origin: a page load makes a new one. */
    doc: number;
  };
}

/**
 * Applies `commands` to the page's overlay, building it first when the page has none (a new
 * document after a navigation, or a host the page removed). Runs in the page.
 */
export function cursorOverlay(commands: OverlayCommand[]): OverlayReport {
  // On a page that is never idle (busy, or on a busy machine) the search asks for a slice at least
  // this often (ms): the timeout is the longest wait before the slice is queued, and it then waits
  // behind the page's own tasks (31 to 37 slices in a stroke of 320 ms measured on a page that never
  // idles, some 140 ms of them, most of them scheduler tasks past halfway). The devbox saw at least
  // 35 scheduler slices and 11 idle callbacks after the priority rose, so a search of some 20 ms of
  // work still ends within one slice of the stroke's time.
  // Keep this constant local because cursorOverlay runs serialized in the page.
  const SLICE_EVERY = 20;
  const strokeTiming = { minBlock: 70, maxBlock: 200, maxRun: 400, trail: 380, landing: 0.3 };
  // The global the overlay keeps its parts under, in the utility world only.
  const GLOBAL = "__turnoAgentCursor";
  type Cursor = {
    el: HTMLElement;
    pill: HTMLElement;
    mark?: string | undefined;
    label: string;
    name: string;
    color: string;
    x: number;
    y: number;
    moves: number;
  };
  type Notch = {
    /** The notch, its body (sized to what it says) and what it says now. */
    el: HTMLElement;
    body: HTMLElement;
    text: NotchText;
    words: string;
    /** What the notch was built for last: it is built again only when that changes. */
    drawn: string;
    identity: string;
    /** Its size, the offset from the middle it settles at (`home`, found at width `homeW`), its center. */
    nw: number;
    nh: number;
    home: number;
    homeW: number;
    /** Whether the notch was the bare orb when its place was looked for. */
    homeSolo: boolean;
    cx: number;
    low: boolean;
    solo: boolean;
    /** The current target: the notch slides beside it. */
    avoid?: OverlayBox;
    /** The cursor whose ring marks `avoid`: the notch comes back as that ring goes. */
    avoidBy?: string;
    /** The countdown of the ring while the person has the controls: it starts again on their input. */
    count?: Animation;
  };
  type Parts = {
    doc: Document;
    host: HTMLElement;
    root: ShadowRoot;
    shell: HTMLElement;
    halo: HTMLElement;
    spin: HTMLElement;
    turn?: Animation;
    light?: readonly [string, string, string];
    lightOnly: boolean;
    badge: HTMLElement;
    badgeText: HTMLElement;
    /** The notch in place of the badge (the `notch` command): built only then. */
    notch?: Notch;
    layer: HTMLElement;
    cursors: Map<string, Cursor>;
    rings: Map<string, HTMLElement>;
    typing: Map<string, HTMLElement>;
    timers: Map<string, number>;
    busy: Set<string>;
    /** What each session's call in flight does, when the notch can say it. */
    doing: Map<string, OverlayDoing>;
    /** The sessions whose call ended a moment ago, until one starts or a while passes. */
    thinking: Set<string>;
    /** The other sessions at work on this browser's other pages (`others`). */
    others: number;
    lastBusy: string;
    paused: boolean;
    yours: boolean;
    step?: OverlayTurn;
    idleMs?: number;
    stuck: boolean;
    why?: { target: string; count: number };
    run?: { steps: number; ms: number };
    /** The run ended a moment ago, and the notch says so until it rests. */
    done: boolean;
    rec?: number;
    visible: boolean;
    reduced: boolean;
    text: OverlayText;
    strokes: number;
    sliceEvery: number;
    /** Cancels the pending slice for each session. */
    strokeScans: Map<string, () => void>;
    /**
     * The last stroke: the blocks the line crosses, those it runs over before the target, the time
     * spent finding them and its longest slice. None drawn at cutoff.
     */
    stroke?: {
      inView: number;
      drawn: number;
      looked: number;
      skipped: number;
      findMs: number;
      /** Time in finish() up to the result, before painting. Zero at cutoff. */
      finishMs: number;
      elapsedMs: number;
      longest: number;
      ms: number;
      boxes: { x: number; y: number }[];
    };
  };
  const w = window as unknown as Record<string, Parts | undefined>;
  const important = (el: HTMLElement, props: Record<string, string>) => {
    for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, "important");
  };
  const CSS = `
    *{box-sizing:border-box}
    .shell{position:fixed;inset:0;pointer-events:none;font:600 12px/16px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;letter-spacing:.01em}
    .halo{position:fixed;inset:0;overflow:hidden;opacity:0;transition:opacity .35s ease;-webkit-mask-image:var(--band);mask-image:var(--band);--band:linear-gradient(to right,#000,transparent 16px),linear-gradient(to left,#000,transparent 16px),linear-gradient(to bottom,#000,transparent 16px),linear-gradient(to top,#000,transparent 16px)}
    .spin{position:absolute;left:50%;top:50%;width:150vmax;height:150vmax;margin:-75vmax 0 0 -75vmax;background:conic-gradient(var(--l1),var(--l2),var(--l3),var(--l1))}
    .badge{position:fixed;top:10px;left:50%;display:flex;align-items:center;gap:7px;padding:5px 11px 5px 9px;border-radius:999px;background:var(--c);color:#fff;box-shadow:0 4px 14px rgba(0,0,0,.22),0 0 0 1px rgba(255,255,255,.25);white-space:nowrap;opacity:0;transform:translate(-50%,-8px);transition:opacity .35s ease,transform .35s ease}
    .dot{width:7px;height:7px;border-radius:50%;background:#fff;box-shadow:0 0 0 0 rgba(255,255,255,.7);animation:pulse 1.4s ease-out infinite}
    .on .halo{opacity:1}
    .only .layer,.only:not(.paused):not(.stuck) .badge{display:none}
    .stuck .halo{animation:breathe 2.4s ease-in-out infinite}
    .thinking .halo{animation:breathe 4s ease-in-out infinite}
    .paused .halo{opacity:.45}
    .yours .halo{opacity:1;--band:linear-gradient(to right,#000,transparent 28px),linear-gradient(to left,#000,transparent 28px),linear-gradient(to bottom,#000,transparent 28px),linear-gradient(to top,#000,transparent 28px);animation:arrive .7s ease-out}
    .paused .badge{color:#2a2110}
    .on .badge{opacity:1;transform:translate(-50%,0)}
    .paused .dot{animation:none;border-radius:1px;width:6px;height:8px;background:linear-gradient(90deg,currentColor 0 35%,transparent 35% 65%,currentColor 65%)}
    .yours .dot{border-radius:50%;width:7px;height:7px;background:currentColor}
    .cursor{position:fixed;z-index:1;left:0;top:0;transform:translate(var(--x),var(--y));transition:transform var(--ms) cubic-bezier(.22,.61,.36,1),opacity .4s ease;will-change:transform}
    .cursor svg{display:block;overflow:visible;filter:drop-shadow(0 2px 4px rgba(0,0,0,.19))}
    .chip{display:grid;place-items:center;width:16px;height:16px;background:#fff;color:var(--c);border-radius:50%}
    .chip>*{width:13px;height:13px;object-fit:contain;font:700 10px/13px system-ui;text-align:center}
    .pill{display:flex;align-items:center;gap:4px;position:absolute;left:14px;top:16px;padding:3px;line-height:16px;font-size:11px;font-weight:500;border-radius:999px;background:var(--c);color:#fff;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.2)}
    .fx .pill{left:auto;right:calc(100% - 4px)}
    .fy .pill{top:auto;bottom:calc(100% - 6px)}
    .idle .cursor{opacity:.6}
    .plain .pill{display:block;left:15px;top:19px;padding:3px 8px;border-radius:3px 10px 10px 10px;font:inherit}
    .plain.fx .pill{left:auto;border-radius:10px 3px 10px 10px}
    .plain.fy .pill{top:auto;border-radius:10px 10px 10px 3px}
    .plain.fx.fy .pill{border-radius:10px 10px 3px 10px}
    .ring{position:fixed;border:2px solid var(--c);border-radius:7px;box-shadow:0 0 0 4px color-mix(in srgb,var(--c) 20%,transparent);opacity:0;transition:opacity .25s ease,left .2s ease,top .2s ease,width .2s ease,height .2s ease}
    .ring.show{opacity:1}
    .trace{position:fixed;inset:0;overflow:hidden}
    .seg{position:fixed;overflow:hidden}
    .seg b,.seg i{position:absolute;left:0;opacity:0}
    .seg b{inset:0}
    .seg i{bottom:0;height:4px;box-shadow:0 0 3px currentColor;border-radius:2px}
    .ripple{position:fixed;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;border:2px solid var(--c);background:color-mix(in srgb,var(--c) 25%,transparent);animation:ripple .6s ease-out forwards}
    .typing{position:fixed;display:flex;align-items:center;gap:3px;padding:4px 7px;border-radius:10px;background:var(--c);color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.2)}
    .typing i{width:4px;height:4px;border-radius:50%;background:#fff;animation:blink 1s infinite}
    .typing i:nth-child(2){animation-delay:.15s}
    .typing i:nth-child(3){animation-delay:.3s}
    @keyframes pulse{0%{box-shadow:0 0 0 0 rgba(255,255,255,.7)}70%{box-shadow:0 0 0 6px rgba(255,255,255,0)}100%{box-shadow:0 0 0 0 rgba(255,255,255,0)}}
    @keyframes breathe{0%,100%{opacity:1}50%{opacity:.5}}
    @keyframes arrive{0%{opacity:0;filter:brightness(1.9)}35%{opacity:1;filter:brightness(1.7)}100%{filter:none}}
    @keyframes ripple{to{transform:scale(3.4);opacity:0}}
    @keyframes blink{0%,100%{opacity:.35}50%{opacity:1}}
    @media (prefers-reduced-motion: reduce){
      .halo,.badge,.cursor,.ring,.yours .halo,.stuck .halo,.thinking .halo{transition:none;animation:none}
      .dot,.typing i{animation:none}
      .ripple{animation-duration:.01s}
    }`;
  // The notch's own rules, adopted only with the notch: without it the shadow root holds the badge's alone.
  const NOTCH_CSS = `
    .notch{--dx:0px;--rim:var(--l1);position:fixed;top:0;left:50%;opacity:0;transform:translate(calc(-50% + var(--dx)),-100%);visibility:hidden;transition:transform .5s cubic-bezier(.3,.8,.2,1),opacity .3s ease,visibility 0s linear .3s;filter:drop-shadow(0 6px 14px color-mix(in srgb,var(--rim) 50%,transparent))}
    .nb{position:relative;overflow:hidden;width:34px;height:30px;border-radius:0 0 15px 15px;background:#0b0b12;color:#fff;transition:width .5s cubic-bezier(.34,1.36,.44,1),height .5s cubic-bezier(.34,1.36,.44,1)}
    .nc{position:absolute;left:0;top:0;display:flex;flex-direction:column;gap:6px;width:max-content;padding:7px 12px 8px 9px}
    .solo .nc{padding:7px 9px}
    .nr{display:flex;align-items:center;gap:8px;min-height:16px;white-space:nowrap}
    .nr em{font-style:normal;font-weight:500;opacity:.62;max-width:220px;overflow:hidden;text-overflow:ellipsis}
    .ns{max-width:250px;margin:-2px 0 0 24px;white-space:normal;font-weight:400;font-size:11px;line-height:1.35;opacity:.72}
    .rim{position:absolute;left:8px;right:8px;bottom:0;height:2px;border-radius:2px;overflow:hidden}
    .rim::before{content:"";position:absolute;top:0;bottom:0;left:0;width:200%;background:linear-gradient(90deg,var(--l1),var(--l2),var(--l3),var(--l1),var(--l2),var(--l3),var(--l1))}
    .on .notch:not(.solo) .rim::before{animation:rim 3.2s linear infinite}
    .orb{display:block;flex:none;width:16px;height:16px;border-radius:50%;background:radial-gradient(circle at 30% 24%,rgba(255,255,255,.96) 0,rgba(255,255,255,.5) 13%,transparent 44%),conic-gradient(from 205deg,var(--l2),var(--l1) 36%,var(--l3) 70%,var(--l2))}
    .two{display:inline-flex}
    .two .orb+.orb{margin-left:-5px;box-shadow:0 0 0 1.5px #0b0b12;filter:hue-rotate(150deg)}
    .dots{display:inline-flex;gap:3px}
    .dots i{width:4px;height:4px;border-radius:50%;background:currentColor;animation:dot 1.2s ease-in-out infinite}
    .dots i:nth-child(2){animation-delay:.15s}
    .dots i:nth-child(3){animation-delay:.3s}
    .count{display:block;flex:none;width:16px;height:16px;transform:rotate(-90deg);fill:none;stroke-width:2.4}
    .count .bg{stroke:rgba(255,255,255,.2)}
    .count .fg{stroke:#F5B93A;stroke-linecap:round;stroke-dasharray:38}
    .bars{display:inline-flex;flex-direction:column;gap:2.5px;width:14px}
    .bars i{height:2px;border-radius:2px;background:linear-gradient(90deg,var(--l1),var(--l2),var(--l3));transform-origin:left;animation:bar 1.1s ease-in-out infinite}
    .bars i:nth-child(2){animation-delay:.14s}
    .bars i:nth-child(3){animation-delay:.28s}
    .caret{width:1.5px;height:12px;background:currentColor;animation:caret .8s steps(2) infinite}
    .line{position:relative;width:46px;height:3px;border-radius:3px;background:rgba(255,255,255,.2);overflow:hidden}
    .line::after{content:"";position:absolute;inset:0;width:40%;border-radius:3px;background:linear-gradient(90deg,var(--l1),var(--l2),var(--l3));animation:run 1.3s ease-in-out infinite}
    .lock{display:block;flex:none;width:14px;height:14px}
    .check{display:block;flex:none;width:16px;height:16px;color:#7CE0A3;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
    .low{top:auto;bottom:0;transform:translate(calc(-50% + var(--dx)),100%)}
    .low .nb{border-radius:15px 15px 0 0}
    .low .rim{top:0;bottom:auto}
    .on .notch,.done .notch{opacity:1;transform:translate(calc(-50% + var(--dx)),0);visibility:inherit;transition-delay:0s}
    .rd{display:block;flex:none;width:10px;height:10px;margin:3px;border-radius:50%;background:#FF4D4D;animation:caret 1.6s steps(2) infinite}
    .paused .notch{--rim:#F5B93A}
    .paused .nr b{color:#F5B93A}
    .paused .rim::before{background:#F5B93A;animation:none}
    .paused .orb{background:radial-gradient(circle at 30% 24%,rgba(255,255,255,.96) 0,rgba(255,255,255,.5) 13%,transparent 44%),conic-gradient(from 205deg,#ffd87a,#F5B93A 40%,#f08a24 72%,#ffd87a)}
    .stuck .notch{--rim:#D23C3C}
    .stuck .nr b{color:#ff8a7c}
    .stuck .rim::before{background:#D23C3C;animation:none}
    .stuck .rim{animation:breathe 1.9s ease-in-out infinite}
    @keyframes rim{to{transform:translateX(-50%)}}
    @keyframes dot{0%,60%,100%{opacity:.25;transform:none}30%{opacity:1;transform:translateY(-2px)}}
    @keyframes bar{0%,100%{transform:scaleX(.15);opacity:.4}50%{transform:scaleX(1);opacity:1}}
    @keyframes caret{50%{opacity:0}}
    @keyframes run{from{transform:translateX(-100%)}to{transform:translateX(250%)}}
    @media (prefers-reduced-motion: reduce){
      .notch,.nb{transition:none;animation:none}
      .notch *,.rim::before,.line::after{animation:none!important}
    }`;

  const build = (): Parts => {
    const host = document.createElement("turno-agent-cursor");
    host.setAttribute("aria-hidden", "true");
    host.setAttribute("inert", "");
    important(host, {
      all: "initial",
      display: "block",
      position: "fixed",
      inset: "0",
      width: "100vw",
      height: "100vh",
      margin: "0",
      padding: "0",
      border: "0",
      "z-index": "2147483647",
      "pointer-events": "none",
      contain: "strict",
      overflow: "hidden",
      background: "transparent",
    });
    const root = host.attachShadow({ mode: "closed" });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
    } catch {
      const style = document.createElement("style");
      style.textContent = CSS;
      root.append(style);
    }
    const shell = document.createElement("div");
    shell.className = "shell idle";
    const halo = document.createElement("div");
    halo.className = "halo";
    const spin = document.createElement("div");
    spin.className = "spin";
    halo.append(spin);
    const badge = document.createElement("div");
    badge.className = "badge";
    const dot = document.createElement("span");
    dot.className = "dot";
    const badgeText = document.createElement("span");
    badge.append(dot, badgeText);
    const layer = document.createElement("div");
    layer.className = "layer";
    shell.append(halo, layer, badge);
    root.append(shell);
    document.documentElement.append(host);
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    return {
      doc: document,
      host,
      root,
      shell,
      halo,
      spin,
      lightOnly: false,
      badge,
      badgeText,
      layer,
      cursors: new Map(),
      rings: new Map(),
      typing: new Map(),
      timers: new Map(),
      busy: new Set(),
      doing: new Map(),
      thinking: new Set(),
      others: 0,
      lastBusy: "",
      paused: false,
      yours: false,
      stuck: false,
      done: false,
      visible: true,
      reduced,
      strokes: 0,
      sliceEvery: SLICE_EVERY,
      strokeScans: new Map(),
      // Every batch from the host starts with the words (`text`).
      text: { working: "", workingAs: "", paused: "", yourTurn: "", stuck: "" },
    };
  };

  /** Adds a sheet of rules to the shadow root, as `build` does. */
  const adopt = (root: ShadowRoot, css: string) => {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    } catch {
      const style = document.createElement("style");
      style.textContent = css;
      root.append(style);
    }
  };

  let p = w[GLOBAL];
  const fresh = !p || p.doc !== document;
  if (!p || fresh) {
    p = build();
    w[GLOBAL] = p;
  } else if (!p.host.isConnected) {
    // The page replaced <html>'s children (or the host itself): put it back.
    document.documentElement.append(p.host);
  }
  const parts = p;

  const later = (name: string, ms: number, fn: () => void) => {
    const old = parts.timers.get(name);
    if (old !== undefined) clearTimeout(old);
    parts.timers.set(
      name,
      window.setTimeout(() => {
        parts.timers.delete(name);
        fn();
      }, ms),
    );
  };
  const showRing = (key: string, r: HTMLElement) => {
    r.classList.remove("wait");
    r.classList.add("show");
    later(`ring:${key}`, 1600, () => {
      r.classList.remove("show");
      // The notch comes back to its place, unless another target has it beside that one since.
      const n = parts.notch;
      if (n?.avoid && n.avoidBy === key) {
        n.avoid = undefined;
        place(n);
      }
    });
  };

  const cursorFor = (key: string): Cursor => {
    let c = parts.cursors.get(key);
    if (c) return c;
    const el = document.createElement("div");
    el.className = "cursor";
    el.style.setProperty("--c", "#2b59ff");
    el.style.setProperty("--x", "-40px");
    el.style.setProperty("--y", "-40px");
    el.style.setProperty("--ms", "0ms");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", "26");
    svg.setAttribute("height", "30");
    svg.setAttribute("viewBox", "0 0 26 30");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    // A Figma-like arrow, its tip at (2, 2).
    path.setAttribute("d", "M2 2 L2 24 L8 18.5 L12 27 L16 25.3 L12 17 L20 17 Z");
    path.setAttribute("fill", "var(--c)");
    path.setAttribute("stroke", "#fff");
    path.setAttribute("stroke-width", "2");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
    const pill = document.createElement("div");
    pill.className = "pill";
    el.append(svg, pill);
    parts.layer.append(el);
    c = { el, pill, label: "", name: "", color: "#2b59ff", x: -40, y: -40, moves: 0 };
    parts.cursors.set(key, c);
    return c;
  };

  const colorOf = (key: string) => parts.cursors.get(key)?.color ?? "#2b59ff";

  // Palettes contain six-digit hex colors. Use the page surface behind the controls.
  const strokeColor = (key: string) => {
    const colors = parts.light;
    if (!colors) return colorOf(key);
    const brightness = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const value = (hex: string) => {
      const n = Number.parseInt(hex.slice(1), 16);
      return brightness(n >> 16, (n >> 8) & 255, n & 255);
    };
    let dark = matchMedia("(prefers-color-scheme: dark)").matches;
    for (const e of [document.body, document.documentElement]) {
      if (!e) continue;
      const [r = 0, g = 0, b = 0, a = 1] =
        getComputedStyle(e)
          .backgroundColor.match(/[0-9.]+/g)
          ?.map(Number) ?? [];
      if (a > 0) {
        dark = brightness(r, g, b) < 128;
        break;
      }
    }
    return colors.reduce((best, c) => ((dark ? value(c) > value(best) : value(c) < value(best)) ? c : best));
  };
  // Only the elements near the target in the document are looked at (3,000 shown ones before it,
  // 1,000 after, and 10,000 hidden ones or SVGs on both sides together, each skipped with its
  // subtree), so the cost does not grow with the page; and in slices of at most 4 ms (checked
  // before each element, hidden or not) that give way to input. The first slice waits for idle
  // time up to the timeout. Later slices also ask for a background task when available, raised
  // to user-visible halfway through. Without a scheduler, timers then advance the search too.
  // The last slice may start within one slice of the stroke's time.
  const BLOCKS =
    "h1,h2,h3,h4,h5,h6,p,img,figure,input:not([type=hidden]),textarea,select,button,[role=button],[role=link],ul,ol,dl,li,table,tr,pre,blockquote,summary,label,a";
  type Block = { e: Element; x: number; y: number; w: number; h: number };
  const inputPending = () =>
    (navigator as unknown as { scheduling?: { isInputPending?: () => boolean } }).scheduling?.isInputPending?.() ===
    true;
  const strokeOver = (key: string, to: OverlayBox, ms: number, from?: { x: number; y: number }) => {
    const t0 = performance.now();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const found: Block[] = [];
    // Clip the straight segment on both axes. Entry time orders the hits
    // even when the pointer itself follows a humanized curve.
    const x = to.x + to.width / 2;
    const a = from ?? { x, y: 0 };
    const dx = x - a.x;
    const dy = to.y + to.height / 2 - a.y;
    const entry = (box: Omit<Block, "e">) => {
      const left = box.x - a.x;
      const right = left + box.w;
      const top = box.y - a.y;
      const bottom = top + box.h;
      if ((!dx && (left > 0 || right < 0)) || (!dy && (top > 0 || bottom < 0))) return;
      const enter = Math.max(0, dx ? (dx > 0 ? left : right) / dx : 0, dy ? (dy > 0 ? top : bottom) / dy : 0);
      const exit = Math.min(1, dx ? (dx > 0 ? right : left) / dx : 1, dy ? (dy > 0 ? bottom : top) / dy : 1);
      return enter <= exit ? enter : undefined;
    };
    const look = (e: Element) => {
      if (!e.matches(BLOCKS)) return;
      let r = e.getBoundingClientRect();
      if (r.bottom < 4 || r.top > vh - 4 || r.right < 4 || r.left > vw - 4 || r.width < 18 || r.height < 10) return;
      // A paragraph or heading of text alone is as wide as its text.
      if (!e.children.length && /^(P|H[1-6]|SUMMARY)$/.test(e.tagName)) {
        const range = document.createRange();
        range.selectNodeContents(e);
        const t = range.getBoundingClientRect();
        if (t.width > 6) r = t;
      }
      const x = Math.max(r.left, 4);
      const y = Math.max(r.top, 4);
      const w = Math.min(r.right, vw - 4) - x;
      const h = Math.min(r.bottom, vh - 4) - y;
      if (w < 18 || h < 10 || r.width * r.height > (vw * vh) / 6) return;
      const block = { e, x, y, w, h };
      if (entry(block) === undefined || !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
      found.push(block);
    };
    // A subtree with no box (`display: contents` has none but shows its children) or an SVG is
    // skipped whole: the walk yields its root, not shown, and goes on past it.
    const shows = (e: Element) =>
      !(e instanceof SVGElement) && (e.checkVisibility() || getComputedStyle(e).display === "contents");
    let at: Element | null = null;
    function* nearby(): Generator<[Element, boolean]> {
      at = document.elementFromPoint(to.x + to.width / 2, to.y + to.height / 2);
      if (!at) return;
      yield [at, true]; // the target itself is a block in view too
      let [shown, hidden] = [0, 0];
      const room = (most: number) => shown < most && hidden < 10000 && found.length < 600;
      const step = (e: Element): [Element, boolean] => {
        const ok = shows(e);
        if (ok) shown++;
        else hidden++;
        return [e, ok];
      };
      // Before it: each earlier sibling, then its subtree from the end, then the parent, unless the
      // walk came down into that parent.
      let e = at;
      let depth = 0;
      while (room(3000)) {
        const s = e.previousElementSibling;
        if (!s) {
          if (!e.parentElement) break;
          e = e.parentElement;
          if (depth > 0) depth--;
          else yield step(e);
          continue;
        }
        e = s;
        let it = step(e);
        yield it;
        while (it[1] && e.lastElementChild && room(3000)) {
          e = e.lastElementChild;
          depth++;
          it = step(e);
          yield it;
        }
      }
      // After it, in document order.
      shown = 0;
      e = at;
      let into = true;
      while (room(1000)) {
        let n = into ? e.firstElementChild : null;
        for (let u: Element | null = e; !n && u; u = u.parentElement) n = u.nextElementSibling;
        if (!n) break;
        e = n;
        const it = step(e);
        into = it[1];
        yield it;
      }
    }
    const near = nearby();
    let work = 0;
    let looked = 0;
    let skipped = 0;
    let longest = 0;
    const { scheduler } = window as { scheduler?: Partial<Scheduler> };
    const postTask = scheduler?.postTask?.bind(scheduler);
    const Controller = typeof TaskController === "function" ? TaskController : AbortController;
    const queueSlice = (resume = false) => {
      const urgent = performance.now() - t0 >= ms / 2;
      const task = resume && postTask ? new Controller() : undefined;
      const hasIdle = typeof requestIdleCallback === "function";
      let timer: number | undefined;
      const cancelIdle = () => {
        if (!hasIdle) window.clearTimeout(id);
        else if (typeof cancelIdleCallback === "function") cancelIdleCallback(id);
      };
      // The cancellation callback also identifies this slice. Only its current owner may scan.
      const take = () => {
        if (parts.strokeScans.get(key) !== cancel) return false;
        parts.strokeScans.delete(key);
        return true;
      };
      const cancel = () => {
        if (!take()) return;
        cancelIdle();
        window.clearTimeout(timer);
        task?.abort();
      };
      const run = (deadline?: IdleDeadline, fromTask = false) => {
        if (!take()) return;
        window.clearTimeout(timer);
        if (fromTask) cancelIdle();
        else task?.abort();
        // An idle win keeps the same slice budget as the task it replaced.
        if (scan(task ? undefined : deadline)) queueSlice(true);
      };
      const id = hasIdle ? requestIdleCallback(run, { timeout: SLICE_EVERY }) : window.setTimeout(run, 0);
      parts.strokeScans.set(key, cancel);
      if (urgent && !postTask && hasIdle) {
        // Make progress between idle callbacks without restarting the idle timeout.
        const advance = () => {
          if (!take()) return;
          if (!scan()) return cancelIdle();
          parts.strokeScans.set(key, cancel);
          timer = window.setTimeout(advance, 0);
        };
        timer = window.setTimeout(advance, 0);
      }
      if (task && postTask) {
        void postTask(() => run(undefined, true), {
          priority: urgent ? "user-visible" : "background",
          signal: task.signal,
        }).catch((error) => {
          if (!task.signal.aborted) throw error;
        });
      }
    };
    const scan = (d?: IdleDeadline) => {
      if (parts.reduced || w[GLOBAL] !== parts) return;
      const start = performance.now();
      if (start - t0 > ms + SLICE_EVERY) {
        parts.stroke = {
          inView: 0,
          drawn: 0,
          looked,
          skipped,
          findMs: work,
          finishMs: 0,
          elapsedMs: performance.now() - t0,
          longest,
          ms,
          boxes: [],
        };
        return;
      }
      const end = start + (!d || d.didTimeout ? 4 : Math.min(4, d.timeRemaining()));
      let done = false;
      while (!done && performance.now() < end && !inputPending()) {
        const n = near.next();
        done = !!n.done;
        if (done) break;
        if (n.value[1]) {
          look(n.value[0]);
          looked++;
        } else skipped++;
      }
      work += performance.now() - start;
      longest = Math.max(longest, performance.now() - start);
      if (done) finish();
      return !done;
    };
    const finish = () => {
      const start = performance.now();
      // A block that holds the target is not before it, and its parts are.
      const kept = found.filter((b) => b.e === at || !b.e.contains(at));
      const all = new Set(kept.map((b) => b.e));
      const blocks = kept.filter((b) => {
        for (let up = b.e.parentElement; up; up = up.parentElement) if (all.has(up)) return false;
        return true;
      });
      const hits: { block: Block; enter: number }[] = [];
      for (const block of blocks) {
        if (block.e === at || at?.contains(block.e)) continue;
        const enter = entry(block);
        if (enter !== undefined) hits.push({ block, enter });
      }
      const before = hits.sort((a, b) => a.enter - b.enter).map((hit) => hit.block);
      const list = [...before, { x: to.x, y: to.y, w: to.width, h: to.height }];
      const boxes = list.map(({ x, y }) => ({ x, y }));
      const finished = performance.now();
      parts.stroke = {
        inView: blocks.length,
        drawn: before.length,
        looked,
        skipped,
        findMs: work,
        finishMs: finished - start,
        elapsedMs: finished - t0,
        longest,
        ms,
        boxes,
      };
      // Each session's line replaces its own still drawn, not another session's.
      for (const t of parts.shell.querySelectorAll<HTMLElement>(".trace")) if (t.dataset.key === key) t.remove();
      const trace = document.createElement("div");
      trace.className = "trace";
      trace.dataset.key = key;
      const color = strokeColor(key);
      const { minBlock, maxBlock, maxRun, landing } = strokeTiming;
      const one = Math.max(minBlock, Math.min(maxBlock, maxRun / list.length));
      const step = (maxRun - one) / Math.max(before.length, 1);
      for (const [i, b] of list.entries()) {
        const seg = document.createElement("div");
        seg.className = "seg";
        const [sw, sh] = [b.w + 6, b.h + 6];
        Object.assign(seg.style, { left: `${b.x - 3}px`, top: `${b.y - 3}px`, width: `${sw}px`, height: `${sh}px` });
        seg.style.borderRadius = `${Math.min(9, sh / 2)}px`;
        const fill = document.createElement("b");
        fill.style.background = color;
        const bar = document.createElement("i");
        const bw = Math.max(24, sw * 0.45);
        Object.assign(bar.style, { width: `${bw}px`, background: color, color });
        seg.append(fill, bar);
        trace.append(seg);
        const timing = { duration: one, delay: i * step, fill: "both" as const };
        fill.animate(
          [{ opacity: 0 }, { opacity: 0.22, offset: 0.35 }, { opacity: 0.22, offset: 0.6 }, { opacity: 0 }],
          timing,
        );
        bar.animate(
          [
            { transform: `translateX(${-bw}px)`, opacity: 0 },
            { opacity: 1, offset: 0.14 },
            { opacity: 1, offset: 0.72 },
            { transform: `translateX(${sw}px)`, opacity: 0 },
          ],
          { ...timing, easing: "cubic-bezier(.4,0,.2,1)" },
        );
      }
      parts.shell.append(trace);
      // The ring waiting for it shows as the line reaches the target.
      later(`land:${key}`, (list.length - 1) * step + one * landing, () => {
        const r = parts.rings.get(key);
        if (r?.classList.contains("wait")) showRing(key, r);
      });
      later(`trace:${key}`, before.length * step + one + 80, () => trace.remove());
    };
    queueSlice();
  };

  // What a person can press: the notch keeps off these where it can.
  const PRESSABLE =
    "a[href],button,input,textarea,select,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=switch],[onclick],[contenteditable=''],[contenteditable=true]";
  // The places tried along an edge, from the middle out.
  const SPOTS = [0.5, 0.56, 0.44, 0.62, 0.38, 0.68, 0.32, 0.74, 0.26, 0.8, 0.2, 0.86, 0.14];
  /**
   * Where along one edge (`ys`: the rows it would cover) the notch covers the fewest pressable
   * things, nearest the middle first; `at` is the offset of its center from the middle.
   */
  const spot = (n: Notch, ys: number[]) => {
    const vw = window.innerWidth;
    const half = Math.min(n.nw, vw - 24) / 2;
    let best = { at: 0, hits: Number.POSITIVE_INFINITY };
    for (const f of SPOTS) {
      const cx = Math.max(half + 12, Math.min(vw - half - 12, vw * f));
      let hits = 0;
      for (const k of [-1, -0.5, 0, 0.5, 1])
        for (const y of ys) {
          // The layer takes no pointer, so the hit test sees the page under it.
          const e = document.elementFromPoint(Math.max(1, Math.min(vw - 1, cx + k * half)), y);
          if (e?.closest(PRESSABLE)) hits++;
        }
      if (hits < best.hits) best = { at: Math.round(cx - vw / 2), hits };
      if (hits === 0) break;
    }
    return best;
  };
  /** Whether the notch shows: its place is looked for only then. */
  const shown = () => parts.shell.classList.contains("on");
  /** Looks for the notch's place: along the top, or the bottom when a wide notch covers less there. */
  const findHome = (n: Notch) => {
    n.homeW = n.nw;
    n.homeSolo = n.solo;
    const h = n.nh;
    const top = spot(n, [3, h / 2, h - 3]);
    const vh = window.innerHeight;
    const bottom = top.hits > 0 && !n.solo ? spot(n, [vh - 3, vh - h / 2, vh - h + 3]) : undefined;
    n.low = bottom !== undefined && bottom.hits < top.hits;
    n.home = (n.low ? bottom : top)!.at;
  };
  /** Puts the notch at its place, or beside the current target when that is under it. */
  const place = (n: Notch) => {
    const vw = window.innerWidth;
    const half = n.nw / 2;
    let cx = vw / 2 + n.home;
    const a = n.avoid;
    const edge = a && (n.low ? a.y + a.height > window.innerHeight - n.nh - 10 : a.y < n.nh + 10);
    if (a && edge && a.x < cx + half + 12 && a.x + a.width > cx - half - 12) {
      const right = a.x + a.width + 16 + half;
      const left = a.x - 16 - half;
      if (right + half <= vw) cx = right;
      else if (left - half >= 0) cx = left;
    }
    n.cx = cx;
    n.el.classList.toggle("low", n.low);
    n.el.style.setProperty("--dx", `${Math.round(cx - vw / 2)}px`);
  };
  const el = (tag: string, cls = "", text = "") => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  /** A padlock, drawn as an SVG in the notch's color. */
  const lock = () => {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "lock");
    svg.setAttribute("viewBox", "0 0 14 14");
    const body = document.createElementNS(NS, "rect");
    for (const [k, v] of Object.entries({ x: "2.5", y: "6", width: "9", height: "6.5", rx: "1.6" }))
      body.setAttribute(k, v);
    body.setAttribute("fill", "currentColor");
    const bow = document.createElementNS(NS, "path");
    bow.setAttribute("d", "M4.5 6V4.4a2.5 2.5 0 0 1 5 0V6");
    bow.setAttribute("fill", "none");
    bow.setAttribute("stroke", "currentColor");
    bow.setAttribute("stroke-width", "1.5");
    svg.append(body, bow);
    return svg;
  };
  /** The check mark a run that ended leads with. */
  const check = () => {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "check");
    svg.setAttribute("viewBox", "0 0 16 16");
    const mark = document.createElementNS(NS, "path");
    for (const [k, v] of Object.entries({ d: "M3.5 8.5l3 3 6-7", fill: "none", stroke: "currentColor" }))
      mark.setAttribute(k, v);
    svg.append(mark);
    return svg;
  };
  /** The ring that empties over `ms`, the time the server waits after the person's last input. */
  const countdown = (n: Notch, ms: number) => {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "count");
    svg.setAttribute("viewBox", "0 0 16 16");
    for (const cls of ["bg", "fg"]) {
      const c = document.createElementNS(NS, "circle");
      for (const [k, v] of Object.entries({ class: cls, cx: "8", cy: "8", r: "6" })) c.setAttribute(k, v);
      svg.append(c);
    }
    // With reduced motion it stays full.
    if (!parts.reduced)
      n.count = svg.lastElementChild?.animate([{ strokeDashoffset: "0" }, { strokeDashoffset: "38" }], {
        duration: ms,
        fill: "forwards",
      });
    return svg;
  };
  const orbs = (n: number) => {
    if (n < 2) return el("span", "orb");
    const two = el("span", "two");
    two.append(el("span", "orb"), el("span", "orb"));
    return two;
  };
  /**
   * Builds what the notch says, when that changed, and sizes it to fit. `lead`: the orb, or two
   * with another agent at work; `main` and `rest` its words; `tail` a sign after them.
   */
  const notch = (
    n: Notch,
    v: {
      solo: boolean;
      n: number;
      lock?: boolean;
      main: string;
      rest: string;
      tail?: "dots" | "bars" | "caret" | "line";
      /** A line under the words; `ring`: the countdown's length, in place of the orb. */
      sub?: string;
      ring?: number;
      /** A flow is being recorded: a red dot in place of the orb. `check`: a run ended. */
      rec?: boolean;
      check?: boolean;
    },
  ) => {
    const sig = JSON.stringify(v);
    n.solo = v.solo;
    if (sig !== n.drawn) {
      n.drawn = sig;
      n.words = [v.main, v.rest, v.sub].filter(Boolean).join(" · ");
      n.el.classList.toggle("solo", v.solo);
      const c = el("div", "nc");
      const row = el("div", "nr");
      n.count?.cancel();
      n.count = undefined;
      row.append(
        v.ring ? countdown(n, v.ring) : v.check ? check() : v.lock ? lock() : v.rec ? el("span", "rd") : orbs(v.n),
      );
      if (v.main) row.append(el("b", "", v.main));
      if (v.rest) row.append(el("em", "", v.rest));
      if (v.tail) {
        const g = el("span", v.tail);
        if (v.tail === "dots" || v.tail === "bars") g.append(el("i"), el("i"), el("i"));
        row.append(g);
      }
      c.append(row);
      if (v.sub) c.append(el("div", "ns", v.sub));
      n.body.querySelector(".nc")?.remove();
      n.body.prepend(c);
      n.nw = c.offsetWidth || n.nw;
      n.nh = c.offsetHeight || n.nh;
      n.body.style.width = `${n.nw}px`;
      n.body.style.height = `${n.nh}px`;
    }
    // Looked for again when its width changed by more than 40 px, or it became or stopped being the
    // orb; while hidden, only once it shows again.
    if (!shown()) n.homeW = -1;
    else if (Math.abs(n.nw - n.homeW) > 40 || n.homeW < 0 || n.solo !== n.homeSolo) findHome(n);
    place(n);
  };

  /** What the notch says of a call in flight, when it can say what the call does. */
  const said = (n: Notch, k: number, d: OverlayDoing | undefined) => {
    const t = n.text;
    if (!d) return undefined;
    if (d.kind === "login")
      return {
        solo: false,
        n: k,
        lock: true,
        main: t.signingIn,
        rest: d.object === "passkey" ? t.neverSeesPasskey : t.neverSees,
      };
    if (d.kind === "open") return { solo: false, n: k, main: t.opening, rest: d.object, tail: "line" as const };
    if (d.kind === "back" || d.kind === "forward")
      return { solo: false, n: k, main: d.kind === "back" ? t.back : t.forward, rest: "", tail: "line" as const };
    if (d.kind === "read") return { solo: false, n: k, main: t.reading, rest: "", tail: "bars" as const };
    if (d.kind === "click") return { solo: false, n: k, main: t.clicking, rest: d.object };
    return { solo: false, n: k, main: t.typing, rest: d.object, tail: "caret" as const };
  };

  /** Why a session looks stuck: its target, then how many times the same step failed. */
  const stuckWhy = (n: Notch, why: { target: string; count: number }) => {
    const times = n.text.stuckWhy.split("{n}").join(String(why.count));
    return why.target ? `${why.target}: ${times}` : `${times.charAt(0).toUpperCase()}${times.slice(1)}`;
  };

  const paintBadge = () => {
    const on = parts.busy.size > 0 || parts.thinking.size > 0 || parts.paused || parts.stuck;
    const stuck = parts.stuck && !parts.paused;
    const thinking = parts.busy.size === 0 && parts.thinking.size > 0 && !parts.paused && !stuck;
    parts.shell.classList.toggle("on", on);
    parts.shell.classList.toggle("idle", !on);
    parts.shell.classList.toggle("paused", parts.paused);
    parts.shell.classList.toggle("yours", parts.paused && parts.yours);
    parts.shell.classList.toggle("stuck", stuck);
    parts.shell.classList.toggle("thinking", thinking);
    // Whose light it is: a session at work, else one that thinks.
    const key = parts.busy.has(parts.lastBusy)
      ? parts.lastBusy
      : ([...parts.busy][0] ??
        (parts.thinking.has(parts.lastBusy) ? parts.lastBusy : ([...parts.thinking][0] ?? parts.lastBusy)));
    // The person's turn, or their controls: sun, the same at every identity.
    const color = parts.paused ? "#F5B93A" : stuck ? "#D23C3C" : colorOf(key);
    // The colors change only while it shows: one that fades out keeps the colors it had.
    if (on) {
      const light = parts.paused || stuck ? [color, color, color] : (parts.light ?? [color, color, color]);
      for (const [i, c] of light.entries()) {
        parts.halo.style.setProperty(`--l${i + 1}`, c);
        parts.notch?.el.style.setProperty(`--l${i + 1}`, c);
      }
    }
    // It turns only while it shows (and while it fades out); standing still it costs nothing.
    const still = parts.timers.get("still");
    if (still !== undefined) {
      clearTimeout(still);
      parts.timers.delete("still");
    }
    if (on && !parts.paused && !stuck && !parts.reduced) {
      parts.turn ??= parts.spin.animate([{ transform: "rotate(0turn)" }, { transform: "rotate(1turn)" }], {
        duration: 11_000,
        iterations: Number.POSITIVE_INFINITY,
      });
      parts.turn.play();
      // Thinking, it turns more than twice as slowly: once every 24 s (the angle it reached stays).
      const rate = thinking ? 11 / 24 : 1;
      if (parts.turn.playbackRate !== rate) parts.turn.playbackRate = rate;
    } else if (!on && !parts.reduced) later("still", 400, () => parts.turn?.pause());
    else parts.turn?.pause();
    if (parts.notch) {
      paintNotch(parts.notch, { key, on, stuck, thinking });
      return;
    }
    parts.badge.style.setProperty("--c", color);
    const name = parts.cursors.get(key)?.name;
    // The other sessions at work: those on this page, or on the browser's other pages (shared
    // tabs), whichever says more.
    const n = Math.max(parts.busy.size - 1, parts.others);
    const others = n > 0 ? ` +${n}` : "";
    parts.badgeText.textContent = parts.paused
      ? parts.yours
        ? parts.text.yourTurn
        : parts.text.paused
      : stuck
        ? parts.text.stuck
        : `${name ? parts.text.workingAs.split("{name}").join(name) : parts.text.working}${others}`;
  };

  /** What the notch says now, from the state `paintBadge` read. */
  const paintNotch = (nt: Notch, s: { key: string; on: boolean; stuck: boolean; thinking: boolean }) => {
    const { key, on, stuck, thinking } = s;
    const done = parts.done && !on && !parts.lightOnly && !!parts.run;
    parts.shell.classList.toggle("done", done);
    const name = parts.cursors.get(key)?.name ?? "";
    // The other sessions at work: those on this page, or on the browser's other pages (shared
    // tabs), whichever says more.
    const n = Math.max(parts.busy.size - 1, parts.others);
    // Only the light (balanced): the bare orb while the agent works, the words once a person is needed.
    const solo = parts.lightOnly && !parts.paused && !stuck;
    // The identity, and the agent with the count of the others once there is more than one; with
    // no identity, the agent.
    const agents = n > 0 ? `${name} +${n}` : name;
    const who = nt.identity || agents;
    const agent = nt.identity && n > 0 ? agents : "";
    const t = nt.text;
    const turn = parts.step;
    const yours = { solo, n: 1, main: t.turns[turn?.kind ?? "step"], rest: "" };
    const idle = parts.idleMs;
    const why = parts.why;
    const stepsOf = (k: number) => (k === 1 ? t.oneStep : t.steps.split("{n}").join(String(k)));
    const run = parts.run;
    const shown: Parameters<typeof notch>[1] =
      done && run
        ? {
            solo,
            n: 1,
            check: true,
            main: t.done,
            rest: `${stepsOf(run.steps)} · ${t.seconds.split("{s}").join(String(Math.round(run.ms / 1000)))}`,
          }
        : parts.paused && parts.yours
          ? {
              ...yours,
              sub: [turn?.text, turn?.kind === "last-click" ? t.clickHint : ""].filter(Boolean).join(" · "),
            }
          : parts.paused
            ? idle
              ? {
                  solo,
                  n: 1,
                  main: t.paused,
                  rest: "",
                  ring: idle,
                  sub: t.goesOn.split("{s}").join(String(idle / 1000)),
                }
              : { solo, n: 1, main: t.paused, rest: "", sub: t.waits }
            : stuck
              ? {
                  solo,
                  n: 1,
                  main: t.stuck,
                  rest: "",
                  ...(why ? { sub: stuckWhy(nt, why) } : {}),
                }
              : solo
                ? { solo, n: 1, main: "", rest: "" }
                : thinking
                  ? { solo, n: n + 1, main: t.thinking, rest: "", tail: "dots" }
                  : (said(nt, n + 1, parts.busy.has(key) ? parts.doing.get(key) : undefined) ?? {
                      solo,
                      n: n + 1,
                      main: who,
                      rest: agent,
                    });
    // A flow being recorded: a red dot, and under what the call does, the steps kept so far.
    const rec = parts.rec;
    notch(
      nt,
      rec !== undefined && !solo && !parts.paused && !stuck && !done
        ? { ...shown, rec: true, sub: [shown.sub, `${t.recording} · ${stepsOf(rec)}`].filter(Boolean).join(" · ") }
        : shown,
    );
  };

  // Reduced motion turned on or off while the page is open: the light follows it.
  if (fresh) {
    window.matchMedia?.("(prefers-reduced-motion: reduce)").addEventListener?.("change", (e) => {
      if (w[GLOBAL] !== parts) return;
      parts.reduced = e.matches;
      if (parts.reduced) {
        parts.notch?.count?.cancel();
        for (const cancel of parts.strokeScans.values()) cancel();
        for (const node of parts.shell.querySelectorAll(":scope > .trace, :scope > .seg")) node.remove();
        for (const [name, id] of parts.timers) {
          if (!name.startsWith("land:") && !name.startsWith("trace:")) continue;
          clearTimeout(id);
          parts.timers.delete(name);
        }
        for (const [key, ring] of parts.rings) if (ring.classList.contains("wait")) showRing(key, ring);
      }
      paintBadge();
    });
  }

  /**
   * Puts the notch in place of the badge, once per document: its element, its sheet of rules, and
   * the listeners it needs. A page whose cursor has no notch never gets any of them.
   */
  const ensureNotch = (text: NotchText): Notch => {
    if (parts.notch) return parts.notch;
    adopt(parts.root, NOTCH_CSS);
    const box = document.createElement("div");
    box.className = "notch";
    const body = document.createElement("div");
    body.className = "nb";
    const rim = document.createElement("div");
    rim.className = "rim";
    body.append(rim);
    box.append(body);
    parts.badge.replaceWith(box);
    const nt: Notch = {
      el: box,
      body,
      text,
      words: "",
      drawn: "",
      identity: "",
      nw: 34,
      nh: 30,
      home: 0,
      homeW: -1,
      homeSolo: false,
      cx: 0,
      low: false,
      solo: false,
    };
    parts.notch = nt;
    // The notch looks for its place again when the page's scroll ends and once a resize settles:
    // what lies under the top edge may have changed. Hidden, it looks once it shows. Listeners of
    // the layer's own world; an inner scroller's scrollend does not reach the window.
    const again = () => {
      if (w[GLOBAL] !== parts) return;
      if (!shown()) {
        nt.homeW = -1;
        return;
      }
      findHome(nt);
      place(nt);
    };
    window.addEventListener("resize", () => later("home", 150, again), { passive: true });
    window.addEventListener("scrollend", again, { passive: true });
    // The person's own input, as the server counts it (`page-activity.ts`): the ring starts over.
    const input = (e: Event) => {
      if (e.isTrusted && w[GLOBAL] === parts && nt.count) nt.count.currentTime = 0;
    };
    for (const type of ["pointerdown", "keydown", "wheel"])
      window.addEventListener(type, input, { capture: true, passive: true });
    return nt;
  };

  // The notch is painted once, after the whole batch: each command only marks it. The badge is
  // painted at each command.
  let dirty = false;
  const paint = () => {
    if (parts.notch) dirty = true;
    else paintBadge();
  };
  for (const cmd of commands) {
    switch (cmd.op) {
      case "text":
        parts.text = cmd.text;
        paint();
        break;
      case "notch":
        ensureNotch(cmd.text).text = cmd.text;
        dirty = true;
        break;
      case "light":
        parts.light = cmd.colors;
        paint();
        break;
      case "only":
        parts.lightOnly = cmd.on;
        parts.shell.classList.toggle("only", cmd.on);
        if (parts.notch) dirty = true;
        break;
      case "actor": {
        const c = cursorFor(cmd.key);
        c.el.classList.toggle("plain", !parts.notch);
        if (!parts.notch) {
          c.pill.textContent = cmd.label;
          c.mark = undefined;
        } else if (c.label !== cmd.label || c.mark !== cmd.mark || !c.pill.firstElementChild) {
          const chip = document.createElement("span");
          chip.className = "chip";
          if (cmd.mark?.startsWith("data:image/")) {
            const image = document.createElement("img");
            image.src = cmd.mark;
            chip.append(image);
          } else {
            const letter = document.createElement("span");
            letter.textContent = Array.from(cmd.label)[0] ?? "";
            chip.append(letter);
          }
          c.pill.replaceChildren(chip, cmd.label);
          c.mark = cmd.mark;
        }
        c.label = cmd.label;
        c.name = cmd.name;
        c.color = cmd.color;
        if (parts.notch) parts.notch.identity = cmd.identity ?? "";
        c.el.style.setProperty("--c", cmd.color);
        break;
      }
      case "move": {
        const c = cursorFor(cmd.key);
        c.x = cmd.x;
        c.y = cmd.y;
        c.el.style.setProperty("--ms", `${parts.reduced ? 0 : Math.max(0, Math.round(cmd.ms))}ms`);
        // The arrow's tip is 2px into its box.
        c.el.style.setProperty("--x", `${Math.round(cmd.x - 2)}px`);
        c.el.style.setProperty("--y", `${Math.round(cmd.y - 2)}px`);
        c.moves++;
        // The label goes left of the arrow near the right edge, and above it near the bottom, so
        // it stays inside the page.
        const pw = c.pill.offsetWidth || 8 * c.label.length + 16;
        const ph = c.pill.offsetHeight || 22;
        const plain = c.el.classList.contains("plain");
        c.el.classList.toggle("fx", cmd.x + (plain ? 13 : 12) + pw + 4 > window.innerWidth);
        c.el.classList.toggle("fy", cmd.y + (plain ? 17 : 14) + ph + 4 > window.innerHeight);
        break;
      }
      case "ring": {
        let ring = parts.rings.get(cmd.key);
        if (!cmd.box) {
          ring?.classList.remove("show");
          if (parts.notch?.avoid) {
            parts.notch.avoid = undefined;
            place(parts.notch);
          }
          break;
        }
        // The notch keeps off the current target.
        if (parts.notch) {
          parts.notch.avoid = cmd.box;
          parts.notch.avoidBy = cmd.key;
          place(parts.notch);
        }
        if (!ring) {
          ring = document.createElement("div");
          ring.className = "ring";
          parts.layer.prepend(ring);
          parts.rings.set(cmd.key, ring);
        }
        const pad = 4;
        ring.style.setProperty("--c", colorOf(cmd.key));
        ring.style.left = `${Math.round(cmd.box.x - pad)}px`;
        ring.style.top = `${Math.round(cmd.box.y - pad)}px`;
        ring.style.width = `${Math.round(cmd.box.width + 2 * pad)}px`;
        ring.style.height = `${Math.round(cmd.box.height + 2 * pad)}px`;
        const r = ring;
        const after = parts.reduced ? 0 : (cmd.after ?? 0);
        if (after > 0) {
          r.classList.remove("show");
          r.classList.add("wait");
          later(`ring:${cmd.key}`, after, () => showRing(cmd.key, r));
        } else showRing(cmd.key, r);
        break;
      }
      case "stroke": {
        if (parts.reduced || cmd.ms <= 0 || (cmd.doc !== undefined && cmd.doc !== performance.timeOrigin)) break;
        parts.strokes++;
        parts.strokeScans.get(cmd.key)?.();
        strokeOver(cmd.key, cmd.box, cmd.ms, cmd.from);
        break;
      }
      case "ripple": {
        if (cmd.trail && !parts.reduced) {
          const { x, y, width, height } = cmd.trail;
          // Replace the target fill so the two opacities never add up.
          for (const trace of parts.shell.querySelectorAll<HTMLElement>(".trace")) {
            if (trace.dataset.key !== cmd.key) continue;
            const fill = trace.lastElementChild?.querySelector("b");
            for (const animation of fill?.getAnimations() ?? []) animation.cancel();
          }
          const tail = document.createElement("div");
          tail.className = "seg";
          Object.assign(tail.style, {
            left: `${x - 3}px`,
            top: `${y - 3}px`,
            width: `${width + 6}px`,
            height: `${height + 6}px`,
            borderRadius: "9px",
            background: strokeColor(cmd.key),
          });
          parts.shell.append(tail);
          tail.animate([{ opacity: 0.22 }, { opacity: 0 }], { duration: strokeTiming.trail, fill: "both" }).onfinish =
            () => tail.remove();
        }
        const dot = document.createElement("div");
        dot.className = "ripple";
        dot.style.setProperty("--c", colorOf(cmd.key));
        dot.style.left = `${Math.round(cmd.x)}px`;
        dot.style.top = `${Math.round(cmd.y)}px`;
        parts.layer.append(dot);
        window.setTimeout(() => dot.remove(), 700);
        break;
      }
      case "typing": {
        const old = parts.typing.get(cmd.key);
        if (!cmd.box) {
          if (!old) break;
          // A fill ends within a frame: the bubble stays up a moment so a person sees it at all.
          const drop = () => {
            old.remove();
            if (parts.typing.get(cmd.key) === old) parts.typing.delete(cmd.key);
          };
          const wait = 900 - (Date.now() - Number(old.dataset.since ?? 0));
          if (wait > 0) later(`typing:${cmd.key}`, wait, drop);
          else drop();
          break;
        }
        const pending = parts.timers.get(`typing:${cmd.key}`);
        if (pending !== undefined) {
          clearTimeout(pending);
          parts.timers.delete(`typing:${cmd.key}`);
        }
        const bubble = old ?? document.createElement("div");
        if (!old) {
          bubble.dataset.since = String(Date.now());
          bubble.className = "typing";
          bubble.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
          parts.layer.append(bubble);
          parts.typing.set(cmd.key, bubble);
        }
        bubble.style.setProperty("--c", colorOf(cmd.key));
        const right = cmd.box.x + cmd.box.width;
        bubble.style.left = `${Math.round(Math.min(right + 6, window.innerWidth - 40))}px`;
        bubble.style.top = `${Math.round(Math.max(cmd.box.y + cmd.box.height / 2 - 9, 2))}px`;
        break;
      }
      case "busy": {
        if (cmd.on) {
          parts.busy.add(cmd.key);
          if (cmd.doing) parts.doing.set(cmd.key, cmd.doing);
          else parts.doing.delete(cmd.key);
          parts.thinking.delete(cmd.key);
          parts.lastBusy = cmd.key;
          parts.done = false;
          for (const name of [`think:${cmd.key}`, `idle:${cmd.key}`, "rest"]) {
            const t = parts.timers.get(name);
            if (t !== undefined) {
              clearTimeout(t);
              parts.timers.delete(name);
            }
          }
          paint();
        } else {
          // A run of calls reads as one stretch of work; between calls the agent thinks, as the
          // live view says (450 ms after a call, until 20 s pass with none).
          later(`think:${cmd.key}`, 450, () => {
            parts.busy.delete(cmd.key);
            parts.doing.delete(cmd.key);
            parts.thinking.add(cmd.key);
            paintBadge();
          });
          later(`idle:${cmd.key}`, 20_000, () => {
            parts.busy.delete(cmd.key);
            parts.thinking.delete(cmd.key);
            // The run ended: the notch says how many steps it took and how long, then rests.
            parts.done = parts.notch !== undefined && parts.busy.size === 0 && parts.thinking.size === 0;
            paintBadge();
            if (parts.done)
              later("rest", 6_000, () => {
                parts.done = false;
                paintBadge();
              });
          });
        }
        break;
      }
      case "run":
        parts.run = { steps: cmd.steps, ms: cmd.ms };
        break;
      case "rec":
        parts.rec = cmd.steps;
        if (parts.notch) dirty = true;
        break;
      case "stuck":
        parts.stuck = cmd.on;
        parts.why = cmd.on ? cmd.why : undefined;
        paint();
        break;
      case "paused":
        parts.paused = cmd.on;
        parts.yours = cmd.on && cmd.yours === true;
        parts.step = parts.yours ? cmd.turn : undefined;
        parts.idleMs = cmd.on && !parts.yours ? cmd.idleMs : undefined;
        paint();
        break;
      case "others":
        if (parts.others !== cmd.n) {
          parts.others = cmd.n;
          paint();
        }
        break;
      case "visible":
        parts.visible = cmd.on;
        parts.host.style.setProperty("visibility", cmd.on ? "visible" : "hidden", "important");
        break;
      case "remove":
        for (const cancel of parts.strokeScans.values()) cancel();
        for (const t of parts.timers.values()) clearTimeout(t);
        parts.turn?.cancel();
        parts.host.remove();
        w[GLOBAL] = undefined;
        break;
    }
  }
  if (dirty && w[GLOBAL] === parts) paintBadge();

  const notchAt = (n: Notch) => ({ left: Math.round(n.cx - n.nw / 2), width: n.nw, low: n.low, solo: n.solo });
  const current = w[GLOBAL];
  return {
    reducedMotion: parts.reduced,
    width: window.innerWidth,
    height: window.innerHeight,
    scroll: { x: window.scrollX, y: window.scrollY },
    state: {
      connected: current !== undefined && parts.host.isConnected,
      visible: parts.visible,
      busy: parts.busy.size > 0,
      paused: parts.paused,
      yours: parts.yours,
      stuck: parts.stuck,
      thinking: parts.shell.classList.contains("thinking"),
      badge: parts.notch ? parts.notch.words : (parts.badgeText.textContent ?? ""),
      ...(parts.notch ? { notch: notchAt(parts.notch) } : {}),
      light: [1, 2, 3].map((i) => parts.halo.style.getPropertyValue(`--l${i}`)),
      turning: parts.turn?.playState === "running",
      lightOnly: parts.lightOnly,
      cursors: [...parts.cursors.entries()].map(([key, c]) => ({
        key,
        label: c.label,
        x: c.x,
        y: c.y,
        moves: c.moves,
        pill: c.el.classList.contains("fx") ? ("left" as const) : ("right" as const),
      })),
      typing: [...parts.typing.keys()],
      doc: performance.timeOrigin,
    },
  };
}
