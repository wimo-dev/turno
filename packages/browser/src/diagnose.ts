import type { Frame, Locator, Page, Request } from "patchright-core";
import type { ToolResult } from "./upstream.js";

/**
 * Click and type errors that say what is in the way. When an action on an element
 * fails because the element cannot take it, Playwright retries until the action timeout and
 * then reports "Timeout 5000ms exceeded" with a call log, which leaves the agent guessing. The
 * host looks at the target once, after the failure, and replaces the error with one that names
 * the element in the way, or the state of the target, and the next step.
 *
 * One case is checked before the call too (`coveredBeforeCall`): a target in view that another
 * element covers, such as a cookie banner over the page. When the same element still covers it
 * a moment later, the call does not run and the agent hears which element is in the way at
 * once, instead of after the 5 second action timeout. That check costs one look at the target
 * per call and scrolls only below a sticky header. An ancestor of the target inside its button or link is not
 * a cover. A click Playwright will not make through the target's own label is pressed once at the
 * target's center when nothing else to click lies there; the answer says whether the target got it.
 *
 * Every message starts with a stable code (`FailureCode`), and the JSON form carries it as `code`.
 *
 * Two timeouts are not failures of the action, and `resolveFailure` answers them as done:
 * - The action was done (Playwright's call log says "click action done") and the page it started
 *   loading had not answered when the action timeout ran out: the click happened, and an error
 *   would make the agent click again, submitting a form twice.
 * - A click whose target never stopped moving (a carousel, a marquee, an animation that loops):
 *   Playwright waits for two frames with the same box, which never come. When the target is
 *   visible, enabled and the topmost element at its center, turno clicks it there once, without
 *   the stability check; when something else is at that point, the error stands.
 */

/** The stock tools whose failures are diagnosed, with the verb for the message. */
const DIAGNOSED_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  browser_click: "click",
  browser_hover: "hover over",
  browser_type: "type into",
  browser_select_option: "select an option in",
  browser_drag: "drag",
});

/** An element as the message names it. */
interface ElementInfo {
  role: string;
  name: string;
  /** A short CSS selector: `#id`, `[data-testid=...]` or `tag.class`. */
  selector: string;
}

type Covered = { state: "covered"; target: ElementInfo; cover: ElementInfo; buttons: string[] } & Marks;
type Marks = { pinned?: true; through?: true };
export type Diagnosis =
  | Covered
  | { state: "hidden"; target: ElementInfo; because?: ElementInfo }
  | { state: "disabled"; target: ElementInfo }
  | { state: "readonly"; target: ElementInfo }
  | { state: "ok"; target: ElementInfo };

/** True for the failures a look at the element can explain: actionability timeouts. */
export function isActionabilityFailure(text: string): boolean {
  if (/Ref \S+ not found in the current page snapshot/.test(text)) return false;
  return /Timeout \d+ms exceeded|intercepts pointer events|element is not (visible|enabled|editable|stable)|outside of the viewport/.test(
    text,
  );
}

/**
 * Runs in the page, on the target element: what keeps an action from it. Self-contained, as
 * Playwright serializes it. `false` looks without scrolling; `{ edits }` scrolls, and with `edits`
 * (the action types into the target) a read-only field is what keeps it. A click, a hover or a
 * drag on a read-only field (a date field that opens a picker) is looked at as on any element.
 */
function inspect(el: Element, look: boolean | { edits: boolean } = true): Diagnosis {
  const scroll = look !== false;
  const clean = (s: string | null | undefined, max = 60) => {
    const t = (s ?? "").replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, max - 3)}...` : t;
  };
  const roleOf = (e: Element): string => {
    const explicit = e.getAttribute("role");
    if (explicit) return explicit.split(" ")[0]!;
    const tag = e.tagName.toLowerCase();
    if (tag === "a") return e.hasAttribute("href") ? "link" : "generic";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "img") return "img";
    if (tag === "dialog") return "dialog";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "input") {
      const type = (e.getAttribute("type") ?? "text").toLowerCase();
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox" || type === "radio") return type;
      return "textbox";
    }
    const landmarks: Record<string, string> = {
      nav: "navigation",
      header: "banner",
      footer: "contentinfo",
      main: "main",
      aside: "complementary",
      form: "form",
    };
    return landmarks[tag] ?? "generic";
  };
  const nameOf = (e: Element): string => {
    const label = e.getAttribute("aria-label");
    if (label) return clean(label);
    const by = e.getAttribute("aria-labelledby");
    if (by) {
      const text = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
      if (clean(text)) return clean(text);
    }
    if (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement || e instanceof HTMLSelectElement) {
      const labelText = e.labels?.[0]?.textContent;
      if (clean(labelText)) return clean(labelText);
      if (e instanceof HTMLInputElement && ["button", "submit", "reset"].includes(e.type) && e.value)
        return clean(e.value);
      const placeholder = e.getAttribute("placeholder");
      if (placeholder) return clean(placeholder);
    }
    const alt = e.getAttribute("alt") ?? e.getAttribute("title");
    if (alt) return clean(alt);
    return clean(e.textContent);
  };
  const selectorOf = (e: Element): string => {
    const tag = e.tagName.toLowerCase();
    if (e.id && /^[A-Za-z][\w-]*$/.test(e.id) && document.querySelectorAll(`#${e.id}`).length === 1)
      return `${tag}#${e.id}`;
    for (const attr of ["data-testid", "data-test", "data-qa", "name"]) {
      const v = e.getAttribute(attr);
      if (v && v.length <= 40 && !/["\\\]]/.test(v)) return `${tag}[${attr}="${v}"]`;
    }
    const classes = [...e.classList].filter((c) => /^[A-Za-z_-][\w-]*$/.test(c) && c.length <= 30).slice(0, 2);
    return classes.length ? `${tag}.${classes.join(".")}` : tag;
  };
  const describe = (e: Element) => ({ role: roleOf(e), name: nameOf(e), selector: selectorOf(e) });
  const target = describe(el);

  const disabled =
    (el as HTMLButtonElement).disabled === true ||
    el.getAttribute("aria-disabled") === "true" ||
    !!el.closest("fieldset[disabled]");
  if (disabled) return { state: "disabled", target };

  const box = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const visible =
    box.width > 0 &&
    box.height > 0 &&
    style.visibility !== "hidden" &&
    (el.checkVisibility ? el.checkVisibility({ opacityProperty: false }) : true);
  if (!visible) {
    // The ancestor that hides it, when it is not the element itself.
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.display === "none" || s.visibility === "hidden" || s.contentVisibility === "hidden")
        return { state: "hidden", target, because: describe(a) };
    }
    return { state: "hidden", target };
  }

  if (
    typeof look === "object" &&
    look.edits &&
    (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
    el.readOnly
  )
    return { state: "readonly", target };

  const scrolled: [Element, number, number][] = [];
  // Each ancestor's scroll, to restore, up through shadow roots' hosts (their targets sit in these boxes too).
  for (let a: Node | null = scroll ? el.parentNode : null; a; a = a instanceof ShadowRoot ? a.host : a.parentNode)
    if (a instanceof Element) scrolled.push([a, a.scrollLeft, a.scrollTop]);
  const restore = () => {
    for (const [a, left, top] of scrolled) a.scrollTo({ left, top, behavior: "instant" });
  };
  if (scroll) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  // Without scrolling, a center outside the viewport cannot be hit-tested: nothing to say yet.
  if (!scroll && (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight)) return { state: "ok", target };
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  const inside = (e: Element | null): boolean => {
    for (let n: Node | null = e; n; n = n instanceof ShadowRoot ? n.host : n.parentNode) if (n === el) return true;
    return false;
  };
  if (!hit || inside(hit)) return { state: "ok", target };
  // Not a cover: an ancestor of the target inside the button or link it belongs to (its `::after`).
  if (hit.contains(el) && el.closest('button, a[href], [role="button"], [role="link"]')?.contains(hit))
    return { state: "ok", target };
  // The target's own label (a floating label over its field) with nothing to click between it and
  // the point hit: a cover a click can go through, as it passes the click on to the target.
  const label = hit.closest("label");
  const between = hit.closest(
    'a[href], button, input, select, textarea, details, summary, label, iframe, embed, audio[controls], video[controls], [role="button"], [role="link"]',
  );
  if (label?.control === el && !(between && between !== label && label.contains(between))) {
    restore();
    return { state: "covered", target, cover: describe(label), buttons: [], through: true };
  }

  // The covering element: the outermost ancestor of what was hit that does not hold the target
  // (the cookie banner, not the paragraph inside it).
  let cover: Element = hit;
  let pinned = /fixed|sticky/.test(getComputedStyle(hit).position);
  while (
    cover.parentElement &&
    cover.parentElement !== document.body &&
    cover.parentElement !== document.documentElement &&
    !cover.parentElement.contains(el)
  ) {
    cover = cover.parentElement;
    pinned ||= /fixed|sticky/.test(getComputedStyle(cover).position);
  }
  // A cover over the view's middle (a backdrop) covers it there too; in a frame, a scroll moves the pages around.
  const middle = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
  if ((middle && cover.contains(middle)) || window !== window.top) pinned = false;
  restore();
  const buttons = [
    ...cover.querySelectorAll('button, [role="button"], a[href], input[type="button"], input[type="submit"]'),
  ]
    .filter((b) => (b as HTMLElement).offsetParent !== null || getComputedStyle(b).position === "fixed")
    .map(nameOf)
    .filter((n) => n)
    .slice(0, 3);
  return { state: "covered", target, cover: describe(cover), buttons, ...(pinned ? { pinned: true as const } : {}) };
}

/** The target of a stock call as a locator: a snapshot ref (`e5`, `f1e5`) or a selector. */
function locatorOf(page: Page, target: string): Locator {
  return /^(f\d+)?e\d+$/.test(target) ? page.getByRef(target) : page.locator(target);
}

/** Looks at the target of a failed call. Undefined when it cannot be found (it is gone). */
async function diagnoseTarget(page: Page, tool: string, target: string): Promise<Diagnosis | undefined> {
  try {
    const look = { edits: tool === "browser_type" };
    return await locatorOf(page, target).first().evaluate(inspect, look, { timeout: 1_000 });
  } catch {
    return undefined;
  }
}

/**
 * The stable code of a diagnosed failure, the first word of its message and the `code` of its JSON
 * form: an agent or a script can branch on it without reading the prose, which may change.
 */
type FailureCode =
  | "ELEMENT_COVERED"
  | "ELEMENT_HIDDEN"
  | "ELEMENT_DISABLED"
  | "ELEMENT_READONLY"
  | "ELEMENT_GONE"
  | "ELEMENT_NOT_STABLE";

function failureCode(d: Diagnosis | undefined): FailureCode {
  if (!d) return "ELEMENT_GONE";
  switch (d.state) {
    case "covered":
      return "ELEMENT_COVERED";
    case "hidden":
      return "ELEMENT_HIDDEN";
    case "disabled":
      return "ELEMENT_DISABLED";
    case "readonly":
      return "ELEMENT_READONLY";
    case "ok":
      return "ELEMENT_NOT_STABLE";
  }
}

function named(e: ElementInfo): string {
  return `${e.role}${e.name ? ` "${e.name}"` : ""} (${e.selector})`;
}

/** The agent-facing message for a diagnosed failure: its code, what is wrong, and the next step. */
export function failureMessage(
  tool: string,
  target: string,
  d: Diagnosis | undefined,
  original: string,
  link = "",
): string {
  const text = explanation(tool, target, d, original, link);
  return sentUnfinished(d, original) ? text : `${failureCode(d)}: ${text}`;
}

/**
 * True when the time ran out while Playwright was sending the action to a target that had passed
 * its checks (visible, enabled, stable) and is fine now, or covered now by an element Playwright
 * never saw take the action (one the action may have opened): the page had not taken the press,
 * which says nothing about the element. Not an element failure, so it gets no element code.
 */
function sentUnfinished(d: Diagnosis | undefined, original: string): boolean {
  return (
    (d?.state === "ok" || d?.state === "covered") &&
    actionUnfinished(original) &&
    !/intercepts pointer events/.test(original)
  );
}

function explanation(tool: string, target: string, d: Diagnosis | undefined, original: string, link: string): string {
  const verb = DIAGNOSED_TOOLS[tool] ?? "act on";
  const first = original.split("\n").find((l) => l.trim()) ?? original;
  const detail = original.startsWith("the call did not run") ? `turno: ${first.trim()}` : `Playwright: ${first.trim()}`;
  if (!d) {
    return [
      `Could not ${verb} ${target}: the element is no longer on the page.`,
      `Next: take a new snapshot (browser_snapshot) and use the ref it shows now.`,
      detail,
    ].join("\n");
  }
  const what = `${named(d.target)}, ${target}`;
  if (sentUnfinished(d, original)) {
    // Name the action by the tool, and the checks by what Playwright logged: a hover or a drag does not wait for "enabled".
    const action = { browser_click: "click", browser_hover: "hover", browser_drag: "drag" }[tool] ?? "action";
    const checks = /element is visible, enabled and stable/.test(stripAnsi(original))
      ? "visible, enabled and stable"
      : "visible and stable";
    // A hover presses nothing: what may have reached the page is the pointer.
    const landed = action === "hover" ? "The pointer may have reached it" : "The press may have landed";
    const cover = d.state === "covered" ? ` ${named(d.cover)} covers it now, which the ${action} may have opened.` : "";
    return [
      `Could not ${verb} ${what}${link} in time, although Playwright had found it ${checks} and was already sending the ${action}: the page had not taken the whole ${action} when the time ran out (a busy machine, or a script of the page holding it). ${landed} and the ${action} may still have run.${cover}`,
      "Next: take a snapshot (browser_snapshot) to see whether it worked before trying again.",
      detail,
    ].join("\n");
  }
  switch (d.state) {
    case "covered":
      return [
        `Could not ${verb} ${what}: ${named(d.cover)} covers it and would get the click instead.`,
        d.buttons.length
          ? `Next: close or answer that element first (it has ${d.buttons.map((b) => `"${b}"`).join(", ")}), then try again; take a new snapshot if the page changed.`
          : "Next: close or scroll past that element first, then try again; take a new snapshot if the page changed.",
        detail,
      ].join("\n");
    case "hidden":
      return [
        `Could not ${verb} ${what}: it is not visible${d.because ? ` (${named(d.because)} hides it)` : ""}.`,
        "Next: open the menu, tab or section that holds it (or wait for it with browser_wait_for), then take a new snapshot and try again.",
        detail,
      ].join("\n");
    case "disabled":
      return [
        `Could not ${verb} ${what}: it is disabled.`,
        "Next: do what enables it first (fill in the required fields, accept the terms), or wait for it with browser_wait_for, then try again.",
        detail,
      ].join("\n");
    case "readonly":
      return [
        `Could not ${verb} ${what}: it is read-only.`,
        "Next: look for the control that sets this value (a picker, a select, an edit button).",
        detail,
      ].join("\n");
    case "ok":
      return [
        neverStable(original)
          ? `Could not ${verb} ${what}${link} in time: it kept moving, and Playwright never saw it hold still (it is visible, enabled and not covered now).`
          : `Could not ${verb} ${what}${link} in time, although it is visible, enabled and not covered now: it was probably moving or covered for a moment.`,
        "Next: try again once; if it fails again, take a new snapshot.",
        detail,
      ].join("\n");
  }
}

/** How long a cover must stay before the call is refused: an overlay fading out is let through. */
const COVER_STABLE_MS = 300;

/**
 * The error text of a diagnosed call, in the shape the call asked for. The JSON form carries the
 * code and, for a covered target, the element in the way.
 */
function errorText(message: string, d: Diagnosis | undefined, json: boolean, original = ""): string {
  if (!json) return `### Error\n${message}`;
  const cover = d?.state === "covered" ? { cover: d.cover } : {};
  const code = sentUnfinished(d, original) ? {} : { code: failureCode(d) };
  return JSON.stringify({ isError: true, ...code, error: message, ...cover }, null, 2);
}

/** The target of a diagnosed call, as its arguments name it. */
function targetOf(args: Record<string, unknown>): string {
  return String(args.target ?? args.startTarget ?? "");
}

/**
 * One look at a target, found within `timeout` ms; undefined when it is not exactly one element
 * or the look fails. The timeout bounds finding the element, not the look itself, which reads the
 * element at once.
 */
async function lookAt(
  page: Page,
  target: string,
  timeout = 500,
  scroll = false,
  fast = false,
): Promise<Diagnosis | { state: "detached" } | undefined> {
  try {
    const locator = locatorOf(page, target);
    if (fast) {
      const read = (): Diagnosis | { state: "detached" } | undefined => undefined;
      read.toString = () =>
        `(els, scroll) => els.length === 1 ? (els[0].isConnected ? (${inspect.toString()})(els[0], scroll) : { state: "detached" }) : undefined`;
      const result = await locator.evaluateAll(read, scroll);
      if (result?.state !== "detached") return result;
      try {
        const retry = (): Diagnosis | { state: "detached" } => ({ state: "detached" });
        retry.toString = () =>
          `(el, scroll) => el.isConnected ? (${inspect.toString()})(el, scroll) : { state: "detached" }`;
        return await locator.evaluate(retry, scroll, { timeout });
      } catch {
        return { state: "detached" };
      }
    }
    if ((await locator.count()) !== 1) return undefined;
    return await locator.evaluate(inspect, scroll, { timeout });
  } catch {
    return undefined;
  }
}

const defaultWait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function coveredError(tool: string, target: string, d: Diagnosis, why: string, json: boolean): ToolResult {
  const message = failureMessage(tool, target, d, why);
  return { isError: true, content: [{ type: "text", text: errorText(message, d, json) }] };
}

/**
 * Before a diagnosed call: when another element covers its target, now and `COVER_STABLE_MS`
 * later, the error that names that element; undefined (run the call) otherwise. Only below a sticky header
 * (pinned, not over the middle, top frame) is the target first scrolled to the middle, once. Otherwise it never
 * scrolls: humanize scrolls to a target out of view with the wheel, as a person would, so such a
 * target, like anything else this check cannot tell (a target not found yet, in a frame), is left
 * to Playwright and the diagnosis after it.
 */
export async function coveredBeforeCall(
  page: Page | undefined,
  tool: string,
  args: Record<string, unknown>,
  json: boolean,
  wait: (ms: number) => Promise<void> = defaultWait,
  fast = false,
): Promise<ToolResult | undefined> {
  if (!page || !(tool in DIAGNOSED_TOOLS)) return undefined;
  const target = targetOf(args);
  if (!target) return undefined;
  // A typing, a select or a plain left click (`resolveFailure` presses it) goes through the target's own label.
  const through =
    tool === "browser_click" ? plainLeft(args) : tool === "browser_type" || tool === "browser_select_option";
  const blocks = (d?: Diagnosis | { state: "detached" }): d is Covered =>
    d?.state === "covered" && !(d.through && through);
  const first = await lookAt(page, target, 500, false, fast);
  const detached = (): ToolResult => ({
    isError: true,
    content: [
      {
        type: "text",
        text: json
          ? JSON.stringify({
              isError: true,
              code: "ELEMENT_GONE",
              error: `ELEMENT_GONE: ${target} changed during the check; retry the action.`,
            })
          : `### Error\nELEMENT_GONE: ${target} changed during the check; retry the action.`,
      },
    ],
  });
  if (first?.state === "detached") return detached();
  if (!blocks(first)) return undefined;
  if (first.pinned) {
    const scrolled = await lookAt(page, target, 500, true, fast);
    if (scrolled?.state === "detached") return detached();
    if (!blocks(scrolled)) return undefined;
  }
  await wait(COVER_STABLE_MS);
  const again = await lookAt(page, target, 500, false, fast);
  if (again?.state === "detached") return detached();
  if (!blocks(again) || again.cover.selector !== first.cover.selector) return undefined;
  return coveredError(tool, target, again, "the call did not run: the target is covered", json);
}

/** The error text of a failed call, without the shape (text or JSON) it came in. */
function originalError(result: ToolResult, json: boolean): string | undefined {
  const first = result.content[0];
  if (!first || first.type !== "text") return undefined;
  const text = (first as { text: string }).text;
  if (json) {
    try {
      return String((JSON.parse(text) as { error?: unknown }).error ?? text);
    } catch {
      /* keep the raw text */
    }
  }
  return text.replace(/^### Error\n/, "");
}

/**
 * True when Playwright's call log says the action itself was done ("click action done"), so the
 * time ran out after it: waiting for the navigation it started. A trial action does nothing.
 */
export function actionWasDone(error: string): boolean {
  return (
    /Timeout \d+ms exceeded/.test(error) && /^\s*(?:\S+\s+)?- (?!trial )[\w ]+ action done\b/m.test(stripAnsi(error))
  );
}

/**
 * True when the time ran out while Playwright was sending the action: the call log says
 * "performing click action" and never "click action done". Sending the press and release waits for
 * the page to take each one, so a handler that holds the page (or a busy machine) keeps the log
 * there: the press (for a hover, the pointer) may have reached the page, and the action may have run.
 */
export function actionUnfinished(error: string): boolean {
  const log = stripAnsi(error);
  return (
    /Timeout \d+ms exceeded/.test(log) &&
    /^\s*(?:\S+\s+)?- performing (?!trial )[\w ]+ action\b/m.test(log) &&
    !actionWasDone(error)
  );
}

/**
 * True when the time ran out because the target never held still: the call log says "element is
 * not stable", and never that the action ran.
 */
export function neverStable(error: string): boolean {
  const log = stripAnsi(error);
  return /Timeout \d+ms exceeded/.test(log) && /element is not stable/.test(log) && !/performing \w+ action/.test(log);
}

/**
 * True when the time ran out after Playwright found the target but before any verdict on it: the
 * call log has no "element is ..." line and never says the action ran. On a busy machine finding
 * the target and the first check can take the whole action timeout. Whether the target moves is
 * then for turno to see (`movesOnScreen`) before it clicks.
 */
export function stabilityUnanswered(error: string): boolean {
  const log = stripAnsi(error);
  return (
    /Timeout \d+ms exceeded/.test(log) &&
    /locator resolved to/.test(log) &&
    !/performing \w+ action/.test(log) &&
    !/element is |intercepts pointer events|not attached|detached from the DOM/.test(log)
  );
}

function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape that starts a color code
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function okResult(message: string, json: boolean, more = {}): ToolResult {
  return {
    content: [
      { type: "text", text: json ? JSON.stringify({ result: message, ...more }, null, 2) : `### Result\n${message}` },
    ],
  };
}

/** What turno saw of a target's motion: its box changed, held, or the page drew no frames to tell. */
type Motion = "moves" | "still" | "no-frames";

/**
 * Runs in the page: "moves" when the target's box changes within the next three animation frames
 * (a carousel or an animation moves it on every frame), "still" when it holds through them, and
 * "no-frames" when three frames do not come within `ms` (a hidden, minimized or covered window
 * draws none; a background tab draws about one a second).
 */
function movesOnScreen(el: Element, ms: number): Promise<Motion> {
  const box = () => {
    const r = el.getBoundingClientRect();
    return `${r.left} ${r.top} ${r.width} ${r.height}`;
  };
  const first = box();
  return new Promise((resolve) => {
    let frames = 0;
    const timer = setTimeout(() => resolve("no-frames"), ms);
    const look = () => {
      if (box() !== first) {
        clearTimeout(timer);
        resolve("moves");
      } else if (++frames >= 3) {
        clearTimeout(timer);
        resolve("still");
      } else requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
}

/** Runs in the page: where the link the target is, or sits in, goes. */
function linkOf(el: Element): string | null {
  return (el.closest("a[href], area[href]") as HTMLAnchorElement | null)?.href ?? null;
}

/**
 * " (a link to <address>)" for a target that is a link, else "". The host's URL mask hides the
 * secrets of the address on the way out, as in a snapshot.
 */
async function linkNote(page: Page, target: string): Promise<string> {
  const href = await locatorOf(page, target)
    .first()
    .evaluate(linkOf, undefined, { timeout: 1_000 })
    .catch(() => null);
  return href ? ` (a link to ${href})` : "";
}

/** Runs in the page: true when the target, or an element inside it, is the topmost at its center. */
function topmostAtCenter(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const hit = el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return !!hit && (hit === el || el.contains(hit));
}

/**
 * Runs in the page: watches, in the capture phase of the target's window, the pointer, mouse and
 * click events of the click turno is about to make. An event that reaches the target or an
 * element inside it is recorded as seen; one that reaches another element (the target moved
 * between the check and the press) is cancelled, so that element's handlers and its default
 * action (a link's navigation) do not run, and that element is recorded. A listener the page
 * registered on the window before this one still sees the event; with `labels`, so does one on the
 * target's own label (from its root: a form-associated custom element has no `labels`). Returns the
 * address a click on the target goes to by itself (its link, or its form's action), if any.
 */
function armLanding(el: Element, labels?: boolean): string | null {
  const doc = el.ownerDocument;
  const win: EventTarget = doc.defaultView ?? doc;
  const store = doc as unknown as Record<string, unknown>;
  (store.__turnoLanding as { off?: () => void } | undefined)?.off?.();
  const types = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick", "contextmenu", "dblclick"];
  const all = labels ? (el.getRootNode() as ParentNode).querySelectorAll("label") : [];
  const own: EventTarget[] = [...all].filter((l) => l.control === el);
  const state: Landing = { seen: false };
  const on = (e: Event) => {
    // By its path (in a shadow root, `target` is only the host). An event on the target counts; one the
    // page's own script fires (`a.click()` in a handler) goes on.
    const path = e.composedPath();
    if (!e.isTrusted || path.includes(el)) {
      state.seen ||= path.includes(el);
      return;
    }
    const hit = path[0] as Element | null;
    if (own.some((l) => path.includes(l))) {
      state.touched = true;
      state.label ||= e.type === "click";
      return;
    }
    // A release elsewhere goes on only after a press on the target's own label that turno let through.
    if ((e.type === "pointerup" || e.type === "mouseup") && state.touched && !state.down) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === "pointerdown" || e.type === "mousedown") state.down = true;
    if (state.outside === undefined && hit && typeof hit === "object" && "tagName" in hit) {
      const text = (hit.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
      state.outside = `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}${text ? ` "${text}"` : ""}`;
    }
  };
  for (const t of types) win.addEventListener(t, on, true);
  state.off = () => {
    for (const t of types) win.removeEventListener(t, on, true);
  };
  store.__turnoLanding = state;
  const link = el.closest("a[href], area[href]") as HTMLAnchorElement | null;
  if (link) return link.href;
  const submit = el.closest("button, input") as HTMLButtonElement | HTMLInputElement | null;
  if (submit?.form && (submit.type === "submit" || submit.type === "image"))
    // `formAction` reads the page's own URL when the button has no `formaction` of its own.
    return submit.hasAttribute("formaction") ? submit.formAction : submit.form.action;
  return null;
}

/** What `armLanding` saw: an event on the target, on its own label (a click), one it cancelled (a press). */
type Landing = { seen: boolean; outside?: string; off?: () => void } & Flags;
type Flags = { touched?: boolean; label?: boolean; down?: boolean };

/** Runs in the target's frame: stops the watch `armLanding` set, and says what it saw. */
function landing(): { armed: boolean; seen?: boolean; touched?: boolean; label?: boolean; outside?: string } {
  const store = document as unknown as Record<string, unknown>;
  const state = store.__turnoLanding as Landing | undefined;
  if (!state) return { armed: false };
  state.off?.();
  store.__turnoLanding = undefined;
  const outside = state.outside === undefined ? {} : { outside: state.outside };
  return { armed: true, seen: state.seen, touched: state.touched === true, label: state.label === true, ...outside };
}

/**
 * Where the one click on a moving target went: on the target; on another element, which turno
 * cancelled (`landedOn` names it); to the target's own link or form address (the page navigated
 * there, so the click reached it even when turno saw none of its events); or nowhere turno could
 * confirm (nothing seen, and no navigation to the target's address). An own address that is the
 * page's own (`href="#"`, a form that posts to itself) proves nothing: any reload goes there, so
 * the click is unconfirmed with `ownIsHere`. `loading`: the click was made, and a page that started
 * loading during it had not answered when the click's time ran out, so the tab still shows the page
 * from before it. `unfinished`: the page had not taken the whole click when its time ran out
 * (`actionUnfinished`), so whether it reached anything is unconfirmed.
 */
type MovingClick =
  | { d: Diagnosis; outcome: "landed" | "navigated"; loading: boolean }
  | { d: Diagnosis; outcome: "unseen" }
  | { d: Diagnosis; outcome: "unconfirmed"; ownIsHere: boolean; loading: boolean; unfinished: boolean }
  | { d: Diagnosis; outcome: "cancelled"; landedOn: string; loading: boolean };

/** Two addresses are the same one but for the fragment (and a form's query, which a GET adds). */
function sameAddress(sent: string, own: string): boolean {
  try {
    const a = new URL(sent);
    const b = new URL(own);
    return a.origin === b.origin && a.pathname === b.pathname && (!b.search || a.search === b.search);
  } catch {
    return false;
  }
}

/**
 * How long the one click on a moving target may take, and how long each check before it may take
 * to find the target: on a busy machine finding it takes as long as the click does. Playwright's
 * timeout bounds only finding the element; the checks themselves read it at once, but for the
 * motion check (`MOTION_MS`).
 */
const MOVING_CLICK_MS = 2_000;

/**
 * How long the motion check waits for three animation frames in the page: a background tab draws
 * about one a second. turno's own wait for the answer adds the time to find the target, and covers
 * a page that runs no timer either.
 */
const MOTION_MS = 3_500;

/** `promise`, or `late` when it has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  promise.catch(() => {});
  try {
    return await Promise.race([promise, new Promise<T>((r) => (timer = setTimeout(() => r(late), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The click a moving target gets: once, where it is now, when it is one element, visible, enabled
 * and the topmost at its center, with where it went (`MovingClick`). With `seeMotion` (Playwright
 * gave no verdict on its stability), only when turno sees it move; "unseen" when the page drew no
 * frames to tell. Undefined when it is not clicked, or the click fails.
 */
async function clickMoving(
  page: Page,
  target: string,
  args: Record<string, unknown>,
  seeMotion: boolean,
): Promise<MovingClick | undefined> {
  const d = await lookAt(page, target, MOVING_CLICK_MS);
  if (d?.state !== "ok") return undefined;
  const locator = locatorOf(page, target);
  let frame: Frame | null = null;
  // The addresses the target's frame was sent to during the click, each hop of a redirect too.
  const sentTo: string[] = [];
  const onRequest = (r: Request) => {
    if (r.isNavigationRequest() && r.frame() === frame) sentTo.push(r.url());
  };
  try {
    if (seeMotion) {
      const motion = await within(
        locator.evaluate(movesOnScreen, MOTION_MS, { timeout: MOVING_CLICK_MS }),
        MOTION_MS + MOVING_CLICK_MS,
        "no-frames",
      );
      if (motion === "no-frames") return { d, outcome: "unseen" };
      if (motion === "still") return undefined;
    }
    if (!(await locator.evaluate(topmostAtCenter, undefined, { timeout: MOVING_CLICK_MS }))) return undefined;
    const handle = await locator.elementHandle({ timeout: MOVING_CLICK_MS });
    frame = handle ? await handle.ownerFrame() : null;
    await handle?.dispose();
    if (!frame) return undefined;
    const own = await locator.evaluate(armLanding, undefined, { timeout: MOVING_CLICK_MS });
    const ownIsHere = typeof own === "string" && sameAddress(frame.url(), own);
    page.on("request", onRequest);
    const options = {
      force: true,
      timeout: MOVING_CLICK_MS,
      ...(typeof args.button === "string" ? { button: args.button as "left" | "right" | "middle" } : {}),
      ...(Array.isArray(args.modifiers)
        ? { modifiers: args.modifiers as ("Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift")[] }
        : {}),
    };
    let loading = false;
    let unfinished = false;
    try {
      if (args.doubleClick === true) await locator.dblclick(options);
      else await locator.click(options);
    } catch (error) {
      // Once the press and release are sent, Playwright's call log says "click action done" and
      // it waits for a page that started loading meanwhile (a link's, a script's of the page, a
      // frame's that targets the top page): a slow one runs out the click's time. That click was
      // made, and that page is still loading. With "performing click action" and no "done", the
      // page was still taking the press or the release (a handler that holds it): the click may
      // have run, so it is not tried again. With neither line the click was never sent: a target
      // that went away keeps Playwright waiting for it, and a navigation the page starts on its own
      // meanwhile (a timer, a meta refresh) is no proof of a click.
      const message = error instanceof Error ? error.message : String(error);
      if (actionWasDone(message)) loading = true;
      else if (actionUnfinished(message)) unfinished = true;
      else throw error;
    }
    // Bounded: a page that still holds its main thread answers no script until it lets go.
    const seen = await within(
      frame.evaluate(landing, undefined, { isolatedContext: true }).catch(() => ({ armed: false }) as const),
      MOVING_CLICK_MS,
      { armed: false } as const,
    );
    if (seen.armed && seen.outside !== undefined) return { d, outcome: "cancelled", landedOn: seen.outside, loading };
    if (unfinished) return { d, outcome: "unconfirmed", ownIsHere, loading: false, unfinished };
    if (seen.armed && seen.seen) return { d, outcome: "landed", loading };
    const wentToOwn = typeof own === "string" && !ownIsHere && sentTo.some((url) => sameAddress(url, own));
    return wentToOwn
      ? { d, outcome: "navigated", loading }
      : { d, outcome: "unconfirmed", ownIsHere, loading, unfinished };
  } catch {
    return undefined;
  } finally {
    page.off("request", onRequest);
  }
}

/** A click with the left button and no modifier key: the only one turno presses through a label. */
const plainLeft = (args: Record<string, unknown>) =>
  (args.button ?? "left") === "left" && !(Array.isArray(args.modifiers) && args.modifiers.length);

/** What a press through the target's own label did, whether a navigation started, and whether the document went away. */
type Through = { d: Covered; outcome: "clicked" | "label_kept" | "unconfirmed" | "cancelled" } & ThroughMore;
type ThroughMore = { loading: boolean; gone: boolean; landedOn?: string };

/**
 * A plain left click Playwright would not make because the target's own label lies over it: pressed
 * once at the target's center, where the label passes it on; its events on any other element are
 * cancelled ("cancelled"). "label_kept": a click reached only the label; "unconfirmed": turno saw no
 * click in time. Undefined when no press was sent.
 */
async function clickThrough(page: Page, target: string, args: Record<string, unknown>): Promise<Through | undefined> {
  if (!plainLeft(args)) return undefined;
  const d = await lookAt(page, target, MOVING_CLICK_MS, true);
  if (d?.state !== "covered" || !d.through) return undefined;
  const locator = locatorOf(page, target);
  let sent = true;
  let handle: Awaited<ReturnType<Locator["elementHandle"]>> | undefined;
  let got: ReturnType<typeof landing> | "gone" | undefined;
  let loading = false;
  const onRequest = (r: Request) => {
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) loading = true;
  };
  page.on("request", onRequest);
  try {
    handle = await locator.elementHandle({ timeout: MOVING_CLICK_MS });
    // Where the look saw only the label over it: the target in the middle of the view.
    await handle?.evaluate((el) => el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }));
    await handle?.evaluate(armLanding, true);
    const options = { force: true, timeout: MOVING_CLICK_MS };
    await (args.doubleClick === true ? locator.dblclick(options) : locator.click(options));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    loading ||= actionWasDone(message);
    sent = loading || actionUnfinished(message);
  } finally {
    page.off("request", onRequest);
    // In the document the watch was armed in: a gone one answers at once, one holding its thread when it lets go.
    const read = handle?.evaluate(landing).catch(() => "gone" as const);
    got = read && (await within(read, MOVING_CLICK_MS, undefined));
    void handle?.dispose().catch(() => {});
  }
  if (!sent) return undefined;
  const seen = typeof got === "object" ? got : { armed: false };
  const { outside } = seen;
  if (outside !== undefined && !seen.seen && !seen.touched)
    return { d, outcome: "cancelled", landedOn: outside, loading, gone: false };
  const outcome =
    outside === undefined && seen.seen ? "clicked" : outside === undefined && seen.label ? "label_kept" : "unconfirmed";
  return { d, outcome, loading, gone: got === "gone", landedOn: outside };
}

/**
 * After a failed stock call: answers as done an action that was done (the page it started is
 * still loading) and a click on a target that never stopped moving, once it is clicked where it
 * is; explains any other actionability failure (`explainFailure`).
 *
 * `held`: the modal state of a dialog in another page of the tab's family (a popup the action
 * opened, say), which holds the tab's scripts. An action not logged as done could not finish its
 * last steps, which run in the tab, and a look at the target would only wait out its time and
 * call the target gone: the answer is that the action did not finish once the dialog opened.
 */
export async function resolveFailure(
  page: Page | undefined,
  tool: string,
  args: Record<string, unknown>,
  result: ToolResult,
  json: boolean,
  held?: readonly string[],
): Promise<ToolResult> {
  if (!result.isError || !page || !(tool in DIAGNOSED_TOOLS)) return result;
  const original = originalError(result, json);
  if (original === undefined) return result;
  const verb = DIAGNOSED_TOOLS[tool]!;
  const target = targetOf(args);
  if (actionWasDone(original)) {
    const noun = tool === "browser_click" ? "click" : "action";
    return okResult(
      [
        `The ${noun} was done. It started loading a page that had not answered when the action timeout ran out, and it keeps loading in this tab.`,
        `Next: wait for what you expect (browser_wait_for) or take a snapshot (browser_snapshot); do not ${verb} ${target || "it"} again.`,
      ].join("\n"),
      json,
    );
  }
  if (held) {
    const message = `${tool} did not finish once a dialog opened in another page of this tab's family, which holds this tab's scripts. What it did in the browser stays done. Answer the dialog with browser_handle_dialog, then look at the page before you try it again.\nPlaywright: ${original.split("\n")[0]}`;
    const modal = held.join("\n");
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: json
            ? JSON.stringify({ isError: true, error: message, "modal state": modal }, null, 2)
            : `### Error\n${message}\n### Modal state\n${modal}`,
        },
      ],
    };
  }
  const unanswered = stabilityUnanswered(original);
  if (tool === "browser_click" && target && (unanswered || neverStable(original))) {
    const clicked = await clickMoving(page, target, args, unanswered);
    if (clicked?.outcome === "unseen") {
      const message = [
        `ELEMENT_NOT_STABLE: Could not click ${named(clicked.d.target)}, ${target}${await linkNote(page, target)} in time: Playwright gave no verdict on whether it holds still, and turno could not see whether it moves, because the page drew no animation frames for ${MOTION_MS / 1000} s (a hidden, minimized or covered window draws none). turno did not click it.`,
        "Next: bring the page's window to the front, then try again.",
      ].join("\n");
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: json
              ? JSON.stringify({ isError: true, code: "ELEMENT_NOT_STABLE", error: message, clicked: false }, null, 2)
              : `### Error\n${message}`,
          },
        ],
      };
    }
    // A page that started loading during the click is still loading: the tab shows the page from
    // before the click until it answers, so a snapshot now would show the target untouched and
    // invite a second click. Whether the click started that page is not known (the page may have
    // navigated by itself meanwhile), so the messages say only that one started.
    const loading = clicked !== undefined && "loading" in clicked && clicked.loading;
    const untilLoaded =
      "had not answered when the click's time ran out: it keeps loading in this tab, and until it does, the tab shows the page from before the click.";
    const waitNext = `Next: wait for that page to load (browser_wait_for) before a snapshot; do not click ${target} again.`;
    if (clicked?.outcome === "cancelled" || clicked?.outcome === "unconfirmed") {
      const what = `${named(clicked.d.target)}, ${target}${await linkNote(page, target)}`;
      const message =
        clicked.outcome === "cancelled"
          ? [
              `ELEMENT_NOT_STABLE: ${what} kept moving, and the one click turno made where it was landed on ${clicked.landedOn} instead. turno cancelled that click, so that element's handlers and links did not run (a script of the page that listens before turno may still have seen it).${loading ? ` A page started loading meanwhile and ${untilLoaded}` : ""}`,
              loading
                ? `Next: wait for that page to load (browser_wait_for), then see whether ${target} still needs a click.`
                : "Next: wait until the target stops (browser_wait_for, or a snapshot to see the page) before clicking it again.",
            ].join("\n")
          : clicked.unfinished
            ? [
                `ELEMENT_NOT_STABLE: ${what} kept moving. turno started one click where it was, but cannot confirm it reached the target: the page had not taken the whole click when its time ran out (a script of the page held it). A script of the page may still be handling the click, or a page it started may be loading: until then, the tab can show the page from before the click.`,
                `Next: wait for the page to settle (browser_wait_for) before a snapshot; do not click ${target} again.`,
              ].join("\n")
            : [
                `ELEMENT_NOT_STABLE: ${what} kept moving. turno clicked once where it was, but cannot confirm the click reached it: turno saw none of the click's events on the target, and ${
                  clicked.ownIsHere
                    ? `the target's link or form goes to this same page, so a reload of it proves nothing. The click may have done something else.${loading ? ` A page started loading during the click and ${untilLoaded}` : ""}`
                    : loading
                      ? `a page started loading during the click, but not at the target's own link or form address. The click may have done something else. That page ${untilLoaded}`
                      : "the page did not go to the target's own link or form address. The click may have done something else."
                }`,
                loading
                  ? waitNext
                  : "Next: take a snapshot (browser_snapshot) to see whether it worked before clicking again.",
              ].join("\n");
      const extra = clicked.outcome === "cancelled" ? { landedOn: clicked.landedOn } : { confirmed: false };
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: json
              ? JSON.stringify({ isError: true, code: "ELEMENT_NOT_STABLE", error: message, ...extra }, null, 2)
              : `### Error\n${message}`,
          },
        ],
      };
    }
    if (clicked)
      return okResult(
        [
          `Clicked ${named(clicked.d.target)}, ${target} where it was: it never stopped moving (a carousel or an animation), so turno checked that it was the topmost element at its center and clicked there once${
            clicked.outcome === "navigated"
              ? loading
                ? `. The page is going to the target's own address, and ${untilLoaded}`
                : ". The page went to the target's own address."
              : `, and the click reached it.${loading ? ` A page started loading during the click and ${untilLoaded}` : ""}`
          }`,
          loading ? waitNext : "Next: take a snapshot (browser_snapshot) to see what the click did.",
        ].join("\n"),
        json,
      );
  }
  if (tool === "browser_click" && target && /intercepts pointer events/.test(original)) {
    const through = await clickThrough(page, target, args);
    if (through?.outcome === "cancelled") {
      const why = `the call did not run: its one press at the target's center, through ${named(through.d.cover)}, landed on ${through.landedOn} instead, and turno cancelled it`;
      return coveredError(tool, target, through.d, why, json);
    }
    if (through) {
      const { d, outcome, loading, gone, landedOn } = through;
      const how = `${named(d.target)}, ${target} through ${named(d.cover)}, which lies over it`;
      return okResult(
        [
          outcome === "clicked"
            ? `Clicked ${how} and passes the click on to it.`
            : `Pressed ${named(d.target)}, ${target} once at its center, through ${named(d.cover)}, which lies over it, but cannot confirm the click reached it: ${landedOn ? `another of its events landed on ${landedOn}, and turno cancelled that one` : outcome === "label_kept" ? "the label kept the click" : gone ? "the target's document went away (a navigation, or its frame was removed)" : "turno saw no click in time"}. The page may have acted on it.`,
          loading
            ? `A navigation started during the click (a page, or a download). Next: wait for it (browser_wait_for); do not click ${target} again.`
            : `Next: take a snapshot (browser_snapshot) to see ${outcome === "clicked" ? "what the click did" : "whether it worked before clicking again"}.`,
        ].join("\n"),
        json,
        { confirmed: outcome === "clicked", outcome },
      );
    }
  }
  return explainFailure(page, tool, args, result, json);
}

/**
 * Rewrites the error of a failed stock call when it is an actionability failure of a diagnosed
 * tool; returns the result as it was otherwise.
 */
export async function explainFailure(
  page: Page | undefined,
  tool: string,
  args: Record<string, unknown>,
  result: ToolResult,
  json: boolean,
): Promise<ToolResult> {
  if (!result.isError || !page || !(tool in DIAGNOSED_TOOLS)) return result;
  const original = originalError(result, json);
  if (original === undefined || !isActionabilityFailure(original)) return result;
  const target = targetOf(args);
  if (!target) return result;
  const d = await diagnoseTarget(page, tool, target);
  const link = d?.state === "ok" && tool === "browser_click" ? await linkNote(page, target) : "";
  const message = failureMessage(tool, target, d, original, link);
  return {
    ...result,
    content: [{ type: "text", text: errorText(message, d, json, original) }, ...result.content.slice(1)],
  };
}
