import type { CDPSession, Page } from "patchright-core";
import { AgentCursor, type AgentCursorOptions, type Point, type Seek, detach, onOwnPage } from "./agent-cursor.js";
import type { OverlayBox, OverlayCommand, OverlayReport } from "./agent-cursor-overlay.js";
import type { HumanCue } from "./live-effects.js";

/**
 * The agent cursor drawn by Chrome itself, the default (`cursor: "auto"`): nothing goes into the
 * page. Over the DevTools protocol, the element the agent acts on gets Chrome's own highlight
 * (`Overlay.highlightRect`), and each click of the agent leaves Chrome's own ripple
 * (`Page.setInputVisualization`, Chrome 158 and later). Both are painted by the browser above the
 * page, so no page script can see them: the page's DOM, its mutation observers and its layout
 * stay as they would be without turno. They show in the window and in the live view, and the
 * highlight is hidden while the model's screenshot is taken.
 *
 * What it does not draw: the named arrow that glides to the target, the light and badge (or notch) around
 * the page, and the typing bubble. Those are elements in the page (`agent-cursor-overlay.ts`),
 * drawn with `cursor: "on"`, and as a fallback here when Chrome refuses the protocol calls (an
 * engine without them, or a Chrome too old for the ripple keeps the highlight).
 *
 * Measured on Chrome 158: `Overlay.highlightNode` is not painted into screencast frames, so the
 * live view would not show it; `highlightRect` is, which is why the box is drawn as a rectangle.
 * The ripple lasts under 150 ms and is painted into frames and screenshots alike.
 *
 * The box takes the color of the action, as the live view draws it: blue for a click, a hover or
 * a drag, violet while the agent types, red for a moment when the call fails, and amber while the
 * browser waits for the person (a pause, or a person step: the step's target, else an outline
 * around the page). Chrome draws one highlight at a time, so each replaces the last.
 *
 * The boxes here are CSS pixels (Playwright's `boundingBox`, the viewport the page reports), and
 * `Overlay.highlightRect` does not take them as such. Measured on Chrome 158 on macOS: it draws
 * the rectangle it gets times the screen's scale factor, in device-independent pixels, and leaves
 * the page zoom out. Sent as is, a box on a Retina screen lands at twice its place and size, and
 * on a zoomed page it misses by the zoom too. So each box goes into device-independent pixels
 * (times the zoom) and is divided by the scale factor, both from `Page.getLayoutMetrics` when the
 * box is drawn: the window can move to another screen and the zoom can change.
 */

/** The tones of the highlight, from the live view's light theme. */
const TONES = {
  agent: [43, 89, 255],
  type: [106, 79, 216],
  bad: [210, 60, 60],
  human: [200, 106, 18],
} as const;
type Tone = keyof typeof TONES;

/** The parts of `Page.getLayoutMetrics` that tell CSS pixels from Chrome's pixels. */
export interface LayoutMetrics {
  /** The layout viewport in device pixels. */
  layoutViewport?: { clientWidth: number; clientHeight: number };
  /** The same viewport in CSS pixels. */
  cssLayoutViewport?: { clientWidth: number; clientHeight: number };
  /** The page zoom (`zoom`, CSS to device-independent pixels). */
  cssVisualViewport?: { zoom?: number };
}

/**
 * What a CSS pixel is worth in `Overlay.highlightRect`: the page zoom over the screen's scale
 * factor. The layout viewport measured in device and in CSS pixels gives the scale factor times
 * the zoom. 1 when the metrics lack a size.
 */
export function highlightScale(m: LayoutMetrics | undefined): number {
  const device = m?.layoutViewport;
  const css = m?.cssLayoutViewport;
  if (!device || !css) return 1;
  const perCss = css.clientWidth > 0 ? device.clientWidth / css.clientWidth : device.clientHeight / css.clientHeight;
  if (!Number.isFinite(perCss) || perCss <= 0) return 1;
  const z = m?.cssVisualViewport?.zoom;
  const zoom = typeof z === "number" && Number.isFinite(z) && z > 0 ? z : 1;
  // perCss is the scale factor times the zoom: zoom / scale factor = zoom * zoom / perCss.
  return (zoom * zoom) / perCss;
}

/** A box in CSS pixels as `Overlay.highlightRect` takes it (whole numbers, at least 1 wide). */
export function highlightRect(box: OverlayBox, scale: number): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.round(box.x * scale),
    y: Math.round(box.y * scale),
    width: Math.max(1, Math.round(box.width * scale)),
    height: Math.max(1, Math.round(box.height * scale)),
  };
}

/** How long a failed call's box stays red. */
const FAILED_MS = 700;

interface Drawn {
  cdp: CDPSession;
  /** The ring shown now and its tone, to show again after a screenshot. */
  box: OverlayBox | null;
  tone: Tone;
  /** The box is an outline around the page (no fill), while the browser waits for the person. */
  outline: boolean;
}

/** What the edge light of `presence: balanced` reads from a batch: whether a call runs, the pause, the shot, the stroke. */
const LIGHT_OPS = new Set<OverlayCommand["op"]>(["busy", "paused", "others", "visible", "remove", "stroke"]);

export class BrowserDrawnCursor extends AgentCursor {
  /** Each page's protocol session, or false when Chrome refused it (then the DOM cursor draws). */
  private readonly sessions = new WeakMap<Page, Promise<Drawn | false>>();

  private readonly blocked: AgentCursorOptions["blocked"];
  private readonly ownOrigin: AgentCursorOptions["ownOrigin"];
  private readonly light: boolean;
  /** The page of the person step a pause is for: at the balanced level it gets the light and the notch. */
  private stepPage: Page | undefined;

  constructor(options: AgentCursorOptions) {
    super({ ...options, maxGlideMs: 0, plainLabel: !options.stroke });
    this.blocked = options.blocked;
    this.ownOrigin = options.ownOrigin;
    this.light = options.light === true;
  }

  private session(page: Page): Promise<Drawn | false> {
    let s = this.sessions.get(page);
    if (!s) {
      s = (async (): Promise<Drawn | false> => {
        try {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("DOM.enable");
          await cdp.send("Overlay.enable");
          // Chrome 158's experimental ripple; an older Chrome still gets the highlight. Nothing waits
          // for it: it is a drawing, and it is set long before the first click lands.
          const send = cdp.send.bind(cdp) as (method: string, params?: object) => Promise<unknown>;
          detach(send("Page.setInputVisualization", { clicks: true }));
          return { cdp, box: null, tone: "agent" as Tone, outline: false };
        } catch {
          return false;
        }
      })();
      this.sessions.set(page, s);
    }
    return s;
  }

  private async show(d: Drawn, box: OverlayBox | null, tone: Tone = "agent", outline = false): Promise<void> {
    d.box = box;
    d.tone = tone;
    d.outline = outline;
    if (!box) {
      await d.cdp.send("Overlay.hideHighlight").catch(() => {});
      return;
    }
    const [r, g, b] = TONES[tone];
    const metrics = (await d.cdp.send("Page.getLayoutMetrics").catch(() => undefined)) as LayoutMetrics | undefined;
    // Another box (or none) may have replaced this one while the metrics were read.
    if (d.box !== box || d.tone !== tone) return;
    await d.cdp
      .send("Overlay.highlightRect", {
        ...highlightRect(box, highlightScale(metrics)),
        color: { r, g, b, a: outline ? 0 : 0.12 },
        outlineColor: { r, g, b, a: 0.9 },
      })
      .catch(() => {});
  }

  /** What the page would report: its viewport and scroll, from the protocol rather than the page. */
  private async report(d: Drawn): Promise<OverlayReport | undefined> {
    try {
      const m = (await d.cdp.send("Page.getLayoutMetrics")) as {
        cssVisualViewport: { clientWidth: number; clientHeight: number };
        cssLayoutViewport?: { pageX: number; pageY: number };
      };
      const scroll = m.cssLayoutViewport ? { x: m.cssLayoutViewport.pageX, y: m.cssLayoutViewport.pageY } : undefined;
      return {
        reducedMotion: true,
        width: m.cssVisualViewport.clientWidth,
        height: m.cssVisualViewport.clientHeight,
        ...(scroll ? { scroll } : {}),
        state: {
          connected: false,
          visible: false,
          busy: false,
          paused: false,
          yours: false,
          stuck: false,
          thinking: false,
          badge: "",
          light: [],
          turning: false,
          lightOnly: false,
          cursors: [],
          typing: [],
          doc: 0,
        },
      } as OverlayReport;
    } catch {
      return undefined;
    }
  }

  /** A failed call: its box turns red a moment, unless another box replaced it meanwhile. */
  private flashFailed(d: Drawn): void {
    // The amber of a step that waits for the person stays: a call that fails meanwhile is not theirs.
    if (d.outline || d.tone === "human") return;
    const box = d.box;
    if (!box) {
      detach(this.show(d, null));
      return;
    }
    detach(this.show(d, box, "bad"));
    const timer = setTimeout(() => {
      if (d.box === box && d.tone === "bad") detach(this.show(d, null));
    }, FAILED_MS);
    timer.unref?.();
  }

  override async send(page: Page, commands: OverlayCommand[], key?: string): Promise<OverlayReport | undefined> {
    // A page's dialog holds its renderer, and the protocol calls with it.
    if (page.isClosed() || this.blocked?.(page) || this.isQuiet(key ?? this.ownerOf(page))) return undefined;
    if (this.own(page)) return undefined;
    const d = await this.session(page);
    if (!d) return await super.send(page, commands, key);
    // The edge light goes in the page, alone. An empty batch (a pause) reaches only a page that has
    // the light already, or the page of the step that needs the person: a tab the agent never
    // worked in gets no element for a pause.
    const forward = commands.filter((c) => LIGHT_OPS.has(c.op));
    const pause = commands.length === 0 && (this.hasOverlay(page) || page === this.stepPage);
    if (this.light && (forward.length > 0 || pause))
      await super.send(page, [{ op: "only", on: true }, ...forward], key);
    for (const c of commands) {
      if (c.op === "ring") await this.show(d, c.box, c.kind === "type" ? "type" : "agent");
      // The call ended: the element is no longer the agent's (a failed one shows red a moment).
      else if (c.op === "busy" && !c.on) {
        if (c.failed) this.flashFailed(d);
        else if (!d.outline) await this.show(d, null);
      } else if (c.op === "remove") await this.show(d, null);
    }
    // What the page reports (its viewport and scroll) is asked for by an empty batch, and goes with
    // each mark to the live view. The arrow's moves and the light draw nothing here and read nothing.
    const reads =
      commands.length === 0 || commands.some((c) => c.op === "ring" || c.op === "ripple" || c.op === "typing");
    return reads ? await this.report(d) : undefined;
  }

  /** Chrome's own pages, extension pages and the live view: nothing is drawn there, and no session opens. */
  private own(page: Page): boolean {
    return onOwnPage(page, this.ownOrigin);
  }

  /** The arrow is not drawn here: a move is only remembered (it places the next ripple), unless the page draws it. */
  private async arrowless(page: Page): Promise<boolean> {
    // A closed page, one a dialog holds, or one of the browser's own has no session to ask, and no
    // overlay to draw either.
    if (page.isClosed() || this.blocked?.(page) || this.own(page)) return true;
    return (await this.session(page)) !== false;
  }

  override async glideTo(page: Page, to: Point, seek?: Seek): Promise<boolean> {
    if (!this.draws(page)) return false;
    if (!(await this.arrowless(page))) return await super.glideTo(page, to, seek);
    // No arrow, so no glide: the caller sends the stroke once the action's input is in.
    this.remember(page, this.ownerOf(page), to);
    return false;
  }

  override async track(page: Page, to: Point, seek?: Seek): Promise<void> {
    if (!this.draws(page)) return;
    if (await this.arrowless(page)) {
      this.remember(page, this.ownerOf(page), to);
      if (seek) await this.seek(page, seek);
    } else await super.track(page, to, seek);
  }

  override async place(page: Page, to: Point): Promise<void> {
    if (!this.draws(page)) return;
    if (await this.arrowless(page)) this.remember(page, this.ownerOf(page), to);
    else await super.place(page, to);
  }

  /**
   * While the browser waits for the person, an amber box: around the step's target when it has
   * one, else an outline just inside the page's edges. Pages with no session yet get none, except
   * the step's own page.
   */
  override async setPaused(
    pages: readonly Page[],
    on: boolean,
    cue?: HumanCue,
    hold?: { text?: string; idleMs?: number },
  ): Promise<void> {
    this.stepPage = on ? cue?.page : undefined;
    await super.setPaused(pages, on, cue, hold);
    for (const page of pages) {
      if (page.isClosed() || this.blocked?.(page) || this.own(page)) continue;
      const mine = cue?.page === page;
      if (!mine && !this.sessions.has(page)) continue;
      const d = await this.session(page);
      if (!d) continue;
      if (!on) {
        if (d.tone === "human") await this.show(d, null);
        continue;
      }
      if (mine && cue?.box) {
        await this.show(d, cue.box, "human");
        continue;
      }
      const view = await this.report(d);
      if (view) await this.show(d, { x: 1, y: 1, width: view.width - 2, height: view.height - 2 }, "human", true);
    }
  }

  override async hiddenDuring<T>(page: Page | undefined, fn: () => Promise<T>): Promise<T> {
    // A call that began with no one watching opens no session for the shot. A box drawn earlier on
    // a session that exists (a failed call's red box after the viewer left, a person step's
    // outline) is still hidden, so the model's screenshot shows the page alone.
    // A page of the browser's own with no session from before gets nothing to hide.
    if (page && this.own(page) && !this.sessions.has(page)) return await fn();
    const quiet = page !== undefined && !this.draws(page);
    const d = page ? (quiet ? await this.sessions.get(page) : await this.session(page)) : false;
    // The edge light in the page (`light`) is hidden for the shot as the overlay always was.
    const shot = this.light ? () => super.hiddenDuring(page, fn) : fn;
    // The layer in the page (the light, or the whole cursor where the protocol is refused) is hidden
    // for the shot even when no one watches now: it may still show from before.
    if (quiet && !(d && d.box)) return await super.hiddenDuring(page, fn);
    if (!d) return await super.hiddenDuring(page, fn);
    const { box, tone, outline } = d;
    if (box) await this.show(d, null);
    try {
      return await shot();
    } finally {
      if (box && d.box === null) await this.show(d, box, tone, outline);
    }
  }
}
