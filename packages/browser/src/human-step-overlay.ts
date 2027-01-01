/**
 * The page side of a person step (`browser_request_human`): one function the host evaluates in
 * a frame, like the agent cursor's overlay (`agent-cursor-overlay.ts`). It runs in Playwright's
 * utility world (patchright's `page.evaluate` default), so the state it keeps on `window` is out
 * of the page's own scripts' reach, and it must stay self-contained: it is sent as source.
 *
 * Two parts, each in a closed shadow root on a host element under `<html>` (never in `<body>`):
 *
 * - the banner, in the top frame: a card fixed at the bottom of the page with the instruction
 *   and a Done button. It counts the person's clicks in the page and the fields they changed
 *   (never what they typed), and Done only from a trusted event (`isTrusted`), so a page script
 *   cannot press it;
 * - the target, in the frame of the element the agent pointed at: a ring around it, and whether
 *   the person pressed or clicked it, from trusted events only.
 *
 * A new document has neither part: the host evaluates the banner again on each poll, which
 * builds it on the new document.
 *
 * With change waits on (`StepView.wake`), the banner's document also keeps a version: every
 * trusted click, changed field and Done, every change to `<html>`'s children (the banner's host
 * removed) or to the document's root and, when the step waits for a selector, every change in the
 * DOM and in its open shadow roots, and the end of a CSS transition or animation, adds one to it.
 * `humanStepWait` resolves once the version differs from the one the host last read, at once when
 * it already does: such a change that lands between the host's read and its wait is not missed.
 * What no observer sees (a shadow root attached later to an element already there, a style that
 * shows an element without a DOM change) is seen at the host's next read. A trusted event is one the browser made from input: the
 * person's own mouse and keys, or the live view's (CDP input). The agent's calls are held while
 * the step lasts, so no agent input reaches the page then.
 */

/** What the banner says, from the host's strings table. */
export interface StepView {
  /** The step this banner belongs to: a new step replaces an old banner. */
  step: string;
  lang: string;
  title: string;
  instruction: string;
  hint: string;
  /** The Done button's label, or null for no button. */
  done: string | null;
  /**
   * Change waits (`--change-waits on`): the document keeps a version for `humanStepWait`; `dom`
   * also counts every DOM change (the step waits for a selector). Absent: nothing is counted.
   */
  wake?: { dom: boolean };
}

export type StepCommand = { op: "banner"; view: StepView } | { op: "target"; step: string } | { op: "remove" };

/** What one document reports. Counts are of this document only; the host adds them up. */
export interface StepReport {
  /** A random key of this document's parts: a new document gets a new one. */
  doc: string;
  /** The banner is on the page now. */
  shown: boolean;
  /** The person pressed Done (a trusted click). */
  done: boolean;
  /** Trusted clicks outside the banner. */
  clicks: number;
  /** Fields the person changed (each counted once). */
  fields: number;
  /** One of them was a password or one-time code field. */
  sensitive: boolean;
  /** Where the Done button is, in viewport pixels (tests click it; its DOM is behind a closed root). */
  doneBox: { x: number; y: number; width: number; height: number } | null;
  /** The target's part, in the frame it was evaluated in. */
  target?: { connected: boolean; pressed: boolean; clicked: boolean };
  /** The document's version, with change waits on (`humanStepWait`). */
  version?: number;
  /** With change waits on: the document has open shadow roots, where an element can appear unseen. */
  shadow?: boolean;
}

/** Applies one command in this frame and reports. Runs in the page. */
export function humanStepOverlay(arg: { cmd: StepCommand; el?: Element }): StepReport {
  const GLOBAL = "__turnoHumanStep";
  const COLOR = "#b25a0c";
  type Banner = {
    doc: Document;
    step: string;
    key: string;
    host: HTMLElement;
    button: HTMLElement | null;
    done: boolean;
    clicks: number;
    fields: number;
    seen: WeakSet<EventTarget>;
    sensitive: boolean;
    /** Change waits (`StepView.wake`): absent with them off. */
    changes?: Changes;
    off: () => void;
  };
  type Changes = {
    version: number;
    waiters: Set<() => void>;
    /** Adds one to the version and wakes the waits; `soon`: once per 16 ms. */
    bump: (soon?: boolean) => void;
    /** The host's style attribute as the banner last set it. */
    style: string | null;
    /** Observes the shadow roots under the document that it does not observe yet; whether there are any. */
    shadows: () => boolean;
  };
  type Target = {
    doc: Document;
    step: string;
    key: string;
    el: Element;
    host: HTMLElement;
    ring: HTMLElement;
    pressed: boolean;
    clicked: boolean;
    off: () => void;
  };
  type State = { banner?: Banner; target?: Target };
  const w = window as unknown as Record<string, State | undefined>;
  const state: State = w[GLOBAL] ?? {};
  w[GLOBAL] = state;
  const { cmd } = arg;

  const randomKey = () => Math.random().toString(36).slice(2, 10);
  const important = (el: HTMLElement, props: Record<string, string>) => {
    for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, "important");
  };
  /** The host's own styles, set again on every poll: a page's script may change them. */
  const HOST_STYLE: Record<string, string> = {
    all: "initial",
    display: "block",
    position: "fixed",
    left: "0",
    top: "0",
    width: "0",
    height: "0",
    margin: "0",
    padding: "0",
    border: "0",
    overflow: "visible",
    "z-index": "2147483647",
    "pointer-events": "none",
    background: "transparent",
    visibility: "visible",
    opacity: "1",
    transform: "none",
    filter: "none",
    "clip-path": "none",
  };
  const makeHost = (tag: string, inert: boolean): { host: HTMLElement; root: ShadowRoot } => {
    const host = document.createElement(tag);
    if (inert) {
      host.setAttribute("aria-hidden", "true");
      host.setAttribute("inert", "");
    }
    important(host, HOST_STYLE);
    return { host, root: host.attachShadow({ mode: "closed" }) };
  };
  const style = (root: ShadowRoot, css: string) => {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      root.adoptedStyleSheets = [sheet];
    } catch {
      const el = document.createElement("style");
      el.textContent = css;
      root.append(el);
    }
  };
  const el = (tag: string, cls: string, text?: string) => {
    const node = document.createElement(tag);
    node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const isEditable = (node: EventTarget | null): node is HTMLElement => {
    if (!node || !(node as Element).tagName) return false;
    const tag = (node as Element).tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (node as HTMLElement).isContentEditable;
  };
  const isSensitive = (node: HTMLElement) => {
    if (node.tagName !== "INPUT") return false;
    const input = node as HTMLInputElement;
    return input.type === "password" || /password|one-time-code/.test(input.autocomplete || "");
  };
  const firstOf = (e: Event) => (e.composedPath()[0] ?? e.target) as EventTarget | null;

  const removeBanner = () => {
    state.banner?.off();
    state.banner?.host.remove();
    state.banner = undefined;
  };
  const removeTarget = () => {
    state.target?.off();
    state.target?.host.remove();
    state.target = undefined;
  };

  const BANNER_CSS = `
    *{box-sizing:border-box}
    .card{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);width:min(560px,calc(100vw - 32px));display:flex;gap:14px;align-items:flex-end;padding:14px 16px 14px 14px;border-radius:12px;border:1px solid rgba(0,0,0,.1);border-left:4px solid ${COLOR};background:#fff;color:#1b1d22;box-shadow:0 12px 32px rgba(0,0,0,.24);font:400 14px/20px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;pointer-events:auto;text-align:left}
    .text{flex:1;min-width:0}
    .title{font-weight:700;font-size:13px;line-height:18px;color:${COLOR};margin:0 0 2px}
    .instruction{font-size:15px;line-height:21px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:40vh;overflow:auto;margin:0}
    .hint{margin:6px 0 0;font-size:12px;line-height:16px;color:#5c5f66}
    button{flex:none;padding:8px 18px;border:0;border-radius:8px;background:${COLOR};color:#fff;font:600 14px/20px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer}
    button:hover{filter:brightness(1.08)}
    button:focus-visible{outline:3px solid rgba(178,90,12,.45);outline-offset:2px}
    @media (prefers-color-scheme: dark){
      .card{background:#1f2126;color:#f1f2f4;border-color:rgba(255,255,255,.12);border-left-color:${COLOR}}
      .hint{color:#a4a8b0}
      .title{color:#ffb057}
    }`;
  const TARGET_CSS = `
    .ring{position:fixed;border:3px solid ${COLOR};border-radius:8px;box-shadow:0 0 0 6px rgba(178,90,12,.22);pointer-events:none;animation:pulse 1.6s ease-in-out infinite}
    @keyframes pulse{50%{box-shadow:0 0 0 11px rgba(178,90,12,.06)}}
    @media (prefers-reduced-motion: reduce){.ring{animation:none}}`;

  /**
   * Change waits: a change adds one to the banner's version and wakes the host's waits. DOM changes
   * come in bursts: they count once per 16 ms, so the host reads at most once a frame. Watched:
   * the document's root (replaced, or the host taken out of it) and, with `dom`, every change under
   * it and in its open shadow roots, and the end of a CSS transition or animation the browser ran.
   */
  const watchChanges = (banner: Banner, dom: boolean) => {
    let soon: ReturnType<typeof setTimeout> | undefined;
    const changes: Changes = {
      version: 0,
      waiters: new Set(),
      bump: (later = false) => {
        if (!later) return wakeAll();
        soon ??= setTimeout(() => {
          soon = undefined;
          wakeAll();
        }, 16);
      },
      style: null,
      shadows: () => false,
    };
    const wakeAll = () => {
      changes.version++;
      for (const w of [...changes.waiters]) w();
    };
    // The step's own parts do not count: the host put back, a ring moved in its closed root. They are
    // these very elements, not the page's own of the same name.
    const ours = (n: Node) => n === banner.host || n === state.target?.host;
    const counts = (r: MutationRecord) =>
      r.type === "childList" ? r.removedNodes.length > 0 || [...r.addedNodes].some((n) => !ours(n)) : !ours(r.target);
    const ALL: MutationObserverInit = { childList: true, subtree: true, attributes: true, characterData: true };
    const watched = new Set<ShadowRoot>();
    let root: Element | null = null;
    let started = false;
    const onRecords = (records: MutationRecord[]) => {
      if (!records.some(counts)) return;
      // A new root (document.documentElement replaced without a navigation), or hosts of watched
      // shadow roots taken out of the page: watch what is in the page now, and only that.
      if (document.documentElement !== root || (records.some((r) => r.removedNodes.length > 0) && hostGone()))
        watchAgain();
      if (dom) for (const r of records) for (const n of r.addedNodes) watchShadows(n);
      changes.bump(true);
    };
    const observer = new MutationObserver(onRecords);
    const hostGone = () => {
      for (const shadow of watched) if (!shadow.host.isConnected) return true;
      return false;
    };
    /**
     * Observes the open shadow roots in `node`'s tree (and theirs); whether it found any. A node no
     * longer in the page (added and taken out again before the records came) has none to watch.
     */
    const watchShadows = (node: Node): boolean => {
      if (!node.isConnected) return false;
      let found = false;
      const visit = (start: Node) => {
        const walker = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT);
        for (let n: Node | null = walker.currentNode; n; n = walker.nextNode()) {
          const shadow = (n as Element).shadowRoot;
          if (!shadow) continue;
          found = true;
          if (!watched.has(shadow)) {
            watched.add(shadow);
            observer.observe(shadow, ALL);
          }
          visit(shadow);
        }
      };
      if (node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) visit(node);
      return found;
    };
    /** Watches the document and its root now, and the open shadow roots still in the page. */
    const watchAgain = () => {
      // An observer cannot let one node go: it starts over without what left the page (an old root,
      // a removed host's shadow root, and what was under them).
      const pending = started ? observer.takeRecords() : [];
      if (started) observer.disconnect();
      started = true;
      root = document.documentElement;
      observer.observe(document, { childList: true });
      if (root) observer.observe(root, dom ? ALL : { childList: true });
      for (const shadow of [...watched]) {
        if (shadow.host.isConnected) observer.observe(shadow, ALL);
        else watched.delete(shadow);
      }
      if (pending.length) onRecords(pending);
    };
    watchAgain();
    if (dom) changes.shadows = () => (document.documentElement ? watchShadows(document.documentElement) : false);
    const onShown = (e: Event) => {
      // Only what the browser ran: a script's own synthetic event is not a change.
      if (e.isTrusted) changes.bump(true);
    };
    if (dom) {
      window.addEventListener("transitionend", onShown, true);
      window.addEventListener("animationend", onShown, true);
    }
    const off = banner.off;
    banner.off = () => {
      off();
      if (dom) {
        window.removeEventListener("transitionend", onShown, true);
        window.removeEventListener("animationend", onShown, true);
      }
      observer.disconnect();
      if (soon !== undefined) clearTimeout(soon);
      changes.bump = () => {};
      // A wait still out ends: its banner is gone.
      wakeAll();
    };
    banner.changes = changes;
  };

  const buildBanner = (view: StepView): Banner => {
    // Without a root there is nowhere to put the banner: nothing is registered (the next read tries again).
    const parent = document.documentElement;
    if (!parent) throw new Error("the document has no root element");
    const { host, root } = makeHost("turno-human-step", false);
    style(root, BANNER_CSS);
    const card = el("div", "card");
    card.setAttribute("role", "region");
    card.setAttribute("aria-label", view.title);
    card.setAttribute("lang", view.lang);
    const text = el("div", "text");
    const instruction = el("p", "instruction", view.instruction);
    instruction.setAttribute("aria-live", "polite");
    text.append(el("p", "title", view.title), instruction, el("p", "hint", view.hint));
    card.append(text);
    const banner: Banner = {
      doc: document,
      step: view.step,
      key: randomKey(),
      host,
      button: null,
      done: false,
      clicks: 0,
      fields: 0,
      seen: new WeakSet(),
      sensitive: false,
      off: () => {},
    };
    if (view.done !== null) {
      const button = el("button", "", view.done);
      button.setAttribute("type", "button");
      // Only the browser's own input counts: a click a script dispatches is not trusted.
      button.addEventListener("click", (e) => {
        if (e.isTrusted) {
          banner.done = true;
          banner.changes?.bump();
        }
      });
      card.append(button);
      banner.button = button;
    }
    root.append(card);
    const onClick = (e: Event) => {
      if (!e.isTrusted || e.composedPath().includes(host)) return;
      banner.clicks++;
      banner.changes?.bump();
    };
    const onField = (e: Event) => {
      const node = firstOf(e);
      if (!e.isTrusted || !isEditable(node)) return;
      banner.changes?.bump();
      if (isSensitive(node)) banner.sensitive = true;
      if (banner.seen.has(node)) return;
      banner.seen.add(node);
      banner.fields++;
    };
    window.addEventListener("click", onClick, true);
    window.addEventListener("input", onField, true);
    window.addEventListener("change", onField, true);
    banner.off = () => {
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("input", onField, true);
      window.removeEventListener("change", onField, true);
    };
    try {
      if (view.wake) watchChanges(banner, view.wake.dom);
      parent.append(host);
    } catch (error) {
      banner.off();
      throw error;
    }
    return banner;
  };

  const placeRing = (t: Target) => {
    const r = t.el.isConnected ? t.el.getBoundingClientRect() : undefined;
    if (!r || (r.width === 0 && r.height === 0)) {
      t.ring.style.display = "none";
      return;
    }
    const pad = 5;
    t.ring.style.display = "block";
    t.ring.style.left = `${Math.round(r.left - pad)}px`;
    t.ring.style.top = `${Math.round(r.top - pad)}px`;
    t.ring.style.width = `${Math.round(r.width + 2 * pad)}px`;
    t.ring.style.height = `${Math.round(r.height + 2 * pad)}px`;
  };

  const buildTarget = (step: string, target: Element): Target => {
    const parent = document.documentElement;
    if (!parent) throw new Error("the document has no root element");
    const { host, root } = makeHost("turno-human-target", true);
    style(root, TARGET_CSS);
    const ring = el("div", "ring");
    root.append(ring);
    const t: Target = {
      doc: document,
      step,
      key: randomKey(),
      el: target,
      host,
      ring,
      pressed: false,
      clicked: false,
      off: () => {},
    };
    const on = (e: Event) => e.isTrusted && e.composedPath().includes(target);
    const onDown = (e: Event) => {
      if (on(e)) t.pressed = true;
    };
    const onClick = (e: Event) => {
      if (on(e)) t.clicked = true;
    };
    const onMove = () => placeRing(t);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("scroll", onMove, { capture: true, passive: true });
    window.addEventListener("resize", onMove, { passive: true });
    t.off = () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
    parent.append(host);
    placeRing(t);
    return t;
  };

  switch (cmd.op) {
    case "banner": {
      const b = state.banner;
      if (!b || b.doc !== document || b.step !== cmd.view.step) {
        if (b && b.doc === document) removeBanner();
        state.banner = buildBanner(cmd.view);
      } else {
        // The page replaced <html>'s children (or the host itself): put it back.
        if (!b.host.isConnected) document.documentElement.append(b.host);
        // A script of the page may have changed the host's styles: set them again. With change
        // waits, only when they differ, so a read that finds nothing changed writes nothing.
        if (!b.changes || b.host.getAttribute("style") !== b.changes.style) {
          b.host.removeAttribute("style");
          important(b.host, HOST_STYLE);
        }
      }
      const shown = state.banner;
      if (shown?.changes) shown.changes.style = shown.host.getAttribute("style");
      break;
    }
    case "target": {
      const t = state.target;
      if (t && t.doc === document && t.step === cmd.step && (!arg.el || t.el === arg.el)) {
        if (!t.host.isConnected) document.documentElement.append(t.host);
      } else if (arg.el) {
        if (t && t.doc === document) removeTarget();
        state.target = buildTarget(cmd.step, arg.el);
      }
      if (state.target && state.target.doc === document) placeRing(state.target);
      break;
    }
    case "remove":
      removeBanner();
      removeTarget();
      w[GLOBAL] = undefined;
      break;
  }

  const b = state.banner && state.banner.doc === document ? state.banner : undefined;
  const r = b?.button?.isConnected ? b.button.getBoundingClientRect() : undefined;
  const t = state.target && state.target.doc === document ? state.target : undefined;
  return {
    doc: b?.key ?? t?.key ?? "",
    shown: b !== undefined && b.host.isConnected,
    done: b?.done ?? false,
    clicks: b?.clicks ?? 0,
    fields: b?.fields ?? 0,
    sensitive: b?.sensitive ?? false,
    doneBox: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null,
    ...(t ? { target: { connected: t.el.isConnected, pressed: t.pressed, clicked: t.clicked } } : {}),
    ...(b?.changes && cmd.op === "banner" ? { version: b.changes.version, shadow: b.changes.shadows() } : {}),
  };
}

/**
 * Waits in the page (the banner's world) until the banner's document `doc` has a version other
 * than `since`, at most `ms`: true on a change (at once when the version already differs, or the
 * banner of `doc` is gone), false when `ms` passed. Runs in the page; self-contained.
 */
export function humanStepWait(arg: { doc: string; since: number; ms: number }): Promise<boolean> {
  type Banner = { doc: Document; key: string; changes?: { version: number; waiters: Set<() => void> } };
  const state = (window as unknown as Record<string, { banner?: Banner } | undefined>).__turnoHumanStep;
  const b = state?.banner;
  const c = b?.changes;
  if (!b || !c || b.doc !== document || b.key !== arg.doc || c.version !== arg.since) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const end = (changed: boolean) => {
      clearTimeout(timer);
      c.waiters.delete(wake);
      resolve(changed);
    };
    const wake = () => end(true);
    const timer = setTimeout(() => end(false), arg.ms);
    c.waiters.add(wake);
  });
}
