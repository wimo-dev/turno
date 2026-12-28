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
 * When an action arrives, a short line of light follows the last three blocks on the pointer path
 * and lands on the target (`stroke`).
 * It animates opacity and transform alone.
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

/** One instruction for the overlay. `key` names a cursor (one per agent session). */
export type OverlayCommand =
  | { op: "text"; text: OverlayText }
  /** The identity's palette (`presence.ts`): the edge light's three colors. */
  | { op: "light"; colors: readonly [string, string, string] }
  /** The light alone, with no arrow, badge or marks (`presence: balanced`, where Chrome draws the marks). */
  | { op: "only"; on: boolean }
  | { op: "actor"; key: string; label: string; name: string; color: string }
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
  | { op: "stroke"; path?: { x: number; y: number }[]; key: string; box: OverlayBox; ms: number; doc?: number }
  | { op: "ripple"; trail?: OverlayBox; key: string; x: number; y: number }
  | { op: "typing"; key: string; box: OverlayBox | null }
  /** `failed`: the call that ended failed (the Chrome-drawn cursor shows its box in red a moment). */
  | { op: "busy"; key: string; on: boolean; failed?: boolean }
  /** How many other sessions have a call in flight on this browser, on any page: the badge's "+N". */
  | { op: "others"; n: number }
  /** The browser waits for the person: `yours` for a step that needs them, else they took the controls. */
  | { op: "paused"; on: boolean; yours?: boolean }
  /** The batch's session looks stuck: red, still, pulsing slowly, until one of its calls works. */
  | { op: "stuck"; on: boolean }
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
    badge: string;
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
  // The global the overlay keeps its parts under, in the utility world only.
  const GLOBAL = "__turnoAgentCursor";
  type Cursor = {
    el: HTMLElement;
    pill: HTMLElement;
    label: string;
    name: string;
    color: string;
    x: number;
    y: number;
    moves: number;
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
    layer: HTMLElement;
    cursors: Map<string, Cursor>;
    rings: Map<string, HTMLElement>;
    typing: Map<string, HTMLElement>;
    timers: Map<string, number>;
    busy: Set<string>;
    /** The sessions whose call ended a moment ago, until one starts or a while passes. */
    thinking: Set<string>;
    /** The other sessions at work on this browser's other pages (`others`). */
    others: number;
    lastBusy: string;
    paused: boolean;
    yours: boolean;
    stuck: boolean;
    visible: boolean;
    reduced: boolean;
    text: OverlayText;
    strokes: number;
    /** Each session's latest stroke (its number in `strokes`): a newer one of the same session supersedes it. */
    latest: Map<string, number>;
    /**
     * The last stroke: the blocks in view, those it runs over before the target, the time spent
     * finding them and its longest slice. None drawn when the search outlasted the stroke.
     */
    stroke?: {
      inView: number;
      drawn: number;
      looked: number;
      skipped: number;
      findMs: number;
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
    .cursor{position:fixed;left:0;top:0;transform:translate(var(--x),var(--y));transition:transform var(--ms) cubic-bezier(.22,.61,.36,1),opacity .4s ease;will-change:transform}
    .cursor svg{display:block;overflow:visible;filter:drop-shadow(0 2px 4px rgba(0,0,0,.19))}
    .pill{position:absolute;left:14px;top:16px;padding:3px 8px;font-size:11px;font-weight:500;border-radius:999px;background:var(--c);color:#fff;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.2)}
    .fx .pill{left:auto;right:calc(100% - 4px)}
    .fy .pill{top:auto;bottom:calc(100% - 6px)}
    .idle .cursor{opacity:.6}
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
      thinking: new Set(),
      others: 0,
      lastBusy: "",
      paused: false,
      yours: false,
      stuck: false,
      visible: true,
      reduced,
      strokes: 0,
      latest: new Map(),
      // Every batch from the host starts with the words (`text`).
      text: { working: "", workingAs: "", paused: "", yourTurn: "", stuck: "" },
    };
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
    later(`ring:${key}`, 1600, () => r.classList.remove("show"));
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
  // before each element, hidden or not) that give way to input, in idle time when the page has
  // some. A slice that the timeout forces (SLICE_EVERY) runs as a task, and a call to the page that
  // arrives during it waits up to that slice, never the whole search. A search that outlasts the
  // stroke draws nothing.
  const BLOCKS =
    "h1,h2,h3,h4,h5,h6,p,img,figure,input:not([type=hidden]),textarea,select,button,[role=button],[role=link],ul,ol,dl,li,table,tr,pre,blockquote,summary,label,a";
  type Block = { e: Element; x: number; y: number; w: number; h: number };
  // On a page that is never idle (busy, or on a busy machine) the search asks for a slice at least
  // this often (ms): the timeout is the longest wait before the slice is queued, and it then waits
  // behind the page's own tasks (10 to 12 slices in a stroke of 320 ms measured on a page that never
  // idles, some 50 ms of them). So a search of some 20 ms of work still ends within the stroke.
  const SLICE_EVERY = 20;
  const inputPending = () =>
    (navigator as unknown as { scheduling?: { isInputPending?: () => boolean } }).scheduling?.isInputPending?.() ===
    true;
  const strokeOver = (key: string, to: OverlayBox, ms: number, path?: { x: number; y: number }[]) => {
    const t0 = performance.now();
    const seq = parts.strokes; // a newer stroke of the same session supersedes this one
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const found: Block[] = [];
    const look = (e: Element) => {
      if (!e.matches(BLOCKS)) return;
      let r = e.getBoundingClientRect();
      if (r.bottom < 4 || r.top > vh - 4 || r.right < 4 || r.left > vw - 4 || r.width < 18 || r.height < 10) return;
      if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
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
      if (w >= 18 && h >= 10 && w * h <= vw * vh * 0.5) found.push({ e, x, y, w, h });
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
      const room = (most: number) => shown < most && hidden < 10000 && found.length <= 600;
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
    const scan = (d: IdleDeadline) => {
      if (w[GLOBAL] !== parts || parts.latest.get(key) !== seq) return; // removed or superseded meanwhile
      const start = performance.now();
      if (start - t0 > ms) {
        parts.stroke = { inView: 0, drawn: 0, looked, skipped, findMs: work, longest, ms, boxes: [] };
        return;
      }
      const end = start + (d.didTimeout ? 4 : Math.min(4, d.timeRemaining()));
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
      if (done) finish(Math.max(0, ms - (performance.now() - t0)));
      else requestIdleCallback(scan, { timeout: SLICE_EVERY });
    };
    const finish = (run: number) => {
      // A block that holds the target is not before it, and its parts are.
      const kept = found.filter((b) => b.e === at || !b.e.contains(at));
      const all = new Set(kept.map((b) => b.e));
      const blocks = kept.filter((b) => {
        for (let up = b.e.parentElement; up; up = up.parentElement) if (all.has(up)) return false;
        return true;
      });
      // A first glide has no previous position. Enter from above the target.
      const x = to.x + to.width / 2;
      const points = path ?? [
        { x, y: 0 },
        { x, y: to.y + to.height / 2 },
      ];
      // Walk backwards until three distinct blocks have been crossed. Clip each
      // segment against the box on both axes to order hits within one step.
      const before: Block[] = [];
      for (let i = points.length - 1; i > 0 && before.length < 3; i--) {
        const a = points[i]!,
          b = points[i - 1]!;
        const dx = b.x - a.x,
          dy = b.y - a.y;
        const hits: { block: Block; enter: number }[] = [];
        for (const block of blocks) {
          if (block.e === at || at?.contains(block.e) || before.includes(block)) continue;
          const left = block.x - a.x,
            right = left + block.w,
            top = block.y - a.y,
            bottom = top + block.h;
          if ((!dx && (left > 0 || right < 0)) || (!dy && (top > 0 || bottom < 0))) continue;
          const enter = Math.max(0, dx ? (dx > 0 ? left : right) / dx : 0, dy ? (dy > 0 ? top : bottom) / dy : 0);
          const exit = Math.min(1, dx ? (dx > 0 ? right : left) / dx : 1, dy ? (dy > 0 ? bottom : top) / dy : 1);
          if (enter <= exit) hits.push({ block, enter });
        }
        for (const hit of hits.sort((a, b) => a.enter - b.enter)) {
          before.unshift(hit.block);
          if (before.length === 3) break;
        }
      }
      const list = [...before, { x: to.x, y: to.y, w: to.width, h: to.height }];
      const boxes = list.map(({ x, y }) => ({ x, y }));
      parts.stroke = { inView: blocks.length, drawn: before.length, looked, skipped, findMs: work, longest, ms, boxes };
      // Each session's line replaces its own still drawn, not another session's.
      for (const t of parts.shell.querySelectorAll<HTMLElement>(".trace")) if (t.dataset.key === key) t.remove();
      const trace = document.createElement("div");
      trace.className = "trace";
      trace.dataset.key = key;
      const color = strokeColor(key);
      const one = 360;
      const step = Math.max(55, (run - one * 0.3) / Math.max(before.length, 1));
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
      later(`land:${key}`, (list.length - 1) * step + one * 0.3, () => {
        const r = parts.rings.get(key);
        if (r?.classList.contains("wait")) showRing(key, r);
      });
      later(`trace:${key}`, before.length * step + one + 80, () => trace.remove());
    };
    requestIdleCallback(scan, { timeout: SLICE_EVERY });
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
      for (const [i, c] of light.entries()) parts.halo.style.setProperty(`--l${i + 1}`, c);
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

  // Reduced motion turned on or off while the page is open: the light follows it.
  if (fresh) {
    window.matchMedia?.("(prefers-reduced-motion: reduce)").addEventListener?.("change", (e) => {
      parts.reduced = e.matches;
      if (w[GLOBAL] === parts) paintBadge();
    });
  }

  for (const cmd of commands) {
    switch (cmd.op) {
      case "text":
        parts.text = cmd.text;
        paintBadge();
        break;
      case "light":
        parts.light = cmd.colors;
        paintBadge();
        break;
      case "only":
        parts.lightOnly = cmd.on;
        parts.shell.classList.toggle("only", cmd.on);
        break;
      case "actor": {
        const c = cursorFor(cmd.key);
        c.label = cmd.label;
        c.name = cmd.name;
        c.color = cmd.color;
        c.pill.textContent = cmd.label;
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
        c.el.classList.toggle("fx", cmd.x + 12 + pw + 4 > window.innerWidth);
        c.el.classList.toggle("fy", cmd.y + 14 + ph + 4 > window.innerHeight);
        break;
      }
      case "ring": {
        let ring = parts.rings.get(cmd.key);
        if (!cmd.box) {
          ring?.classList.remove("show");
          break;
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
        parts.latest.set(cmd.key, parts.strokes);
        strokeOver(cmd.key, cmd.box, cmd.ms, cmd.path);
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
          tail.animate([{ opacity: 0.22 }, { opacity: 0 }], { duration: 600, fill: "both" }).onfinish = () =>
            tail.remove();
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
          parts.thinking.delete(cmd.key);
          parts.lastBusy = cmd.key;
          for (const name of [`think:${cmd.key}`, `idle:${cmd.key}`]) {
            const t = parts.timers.get(name);
            if (t !== undefined) {
              clearTimeout(t);
              parts.timers.delete(name);
            }
          }
          paintBadge();
        } else {
          // A run of calls reads as one stretch of work; between calls the agent thinks, as the
          // live view says (450 ms after a call, until 20 s pass with none).
          later(`think:${cmd.key}`, 450, () => {
            parts.busy.delete(cmd.key);
            parts.thinking.add(cmd.key);
            paintBadge();
          });
          later(`idle:${cmd.key}`, 20_000, () => {
            parts.busy.delete(cmd.key);
            parts.thinking.delete(cmd.key);
            paintBadge();
          });
        }
        break;
      }
      case "stuck":
        parts.stuck = cmd.on;
        paintBadge();
        break;
      case "paused":
        parts.paused = cmd.on;
        parts.yours = cmd.on && cmd.yours === true;
        paintBadge();
        break;
      case "others":
        if (parts.others !== cmd.n) {
          parts.others = cmd.n;
          paintBadge();
        }
        break;
      case "visible":
        parts.visible = cmd.on;
        parts.host.style.setProperty("visibility", cmd.on ? "visible" : "hidden", "important");
        break;
      case "remove":
        for (const t of parts.timers.values()) clearTimeout(t);
        parts.turn?.cancel();
        parts.host.remove();
        w[GLOBAL] = undefined;
        break;
    }
  }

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
      badge: parts.badgeText.textContent ?? "",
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
