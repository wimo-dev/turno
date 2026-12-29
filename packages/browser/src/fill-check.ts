import { randomUUID } from "node:crypto";
import type { ElementHandle, Frame, JSHandle, Locator, Page } from "patchright-core";
import type { KeyGuard } from "./human-input.js";
import { VaultError } from "./vault.js";

/**
 * The last check before a vault value goes into a page. `browser_login` checks the page's origin
 * and each field's frame when it starts; the page may navigate, rebuild a form or move the focus
 * between that check and the write. So each field is pinned to its element (an element handle,
 * which dies with its document) right before it is written, and every write is one step in the
 * page's isolated world that first checks, then writes:
 *
 * - the element is still in the document its frame shows, the one the field was found in;
 * - that document's own origin (`self.origin`, "null" for a sandboxed frame whatever its address),
 *   and the top-level document's, are among the site's origins;
 * - the element is a field of the kind the value goes into (a password input for a password, a
 *   text input for a username or code, a select for a choice), never editable text of another kind;
 * - for a value that goes in at the focus, the element holds the focus of its document, through
 *   open shadow roots, and each frame above it has the focus on the frame that holds it.
 *
 * Without humanize, the value goes in with `execCommand("insertText")` on the element's own
 * document, in the same isolated step as the check, so it can only reach that element; the step
 * then reads the field back. Humanize types real keys at the focus: each key is checked first
 * (`KeyGuard`), and a frame that takes the focus between that check and the key can get at most
 * that one key.
 *
 * A field counts as written once its write begins, never for a step that stopped before it. When a
 * fill stops, what was written is emptied and read back; a field that cannot be read back empty
 * is named as one that may still hold its value (`Cleared`).
 */

/** The kinds of field a vault value goes into. */
export type FieldKind = "password" | "text" | "secret" | "choice" | "select";

/** What the isolated step found; `reason` set when the value may not go in. */
interface Step {
  /** A failure that names where the field is now (origins only), or why it does not take the value. */
  reason?: string;
  /** The field's document closed, or the page took the field out of it. */
  gone?: "document" | "removed";
  /** The step did not answer (its evaluation failed), so what it did is not known. */
  unanswered?: boolean;
  /** The element exists but does not take text yet (hidden, disabled, read-only): wait for it. */
  notReady?: boolean;
  /** The write began: the field may hold some or all of the value. */
  wrote?: boolean;
  /** For clear: the field, or the one that took its place, holds no value of this tool now. */
  empty?: boolean;
  /** For clear: this tool never wrote into the field. */
  untouched?: boolean;
}

interface StepArg {
  mode: "check" | "focus" | "insert" | "select" | "clear" | "read";
  kind: FieldKind;
  origins: readonly string[];
  /** The value for insert and select; for clear, what was written, to find a field put in its place. */
  value?: string;
  /** This write's own record in the page: a fill and its clear share it, and nothing carries over to another. */
  op: string;
  /** For clear: a write whose step did not answer; the field is emptied only if that step wrote. */
  maybe?: boolean;
  /** The field's document when it was found or pinned. */
  doc?: unknown;
  /**
   * The top-level document's own origin, read in its isolated world right before the step: what
   * the step goes by when it cannot read that origin itself.
   */
  top?: string;
  name: string;
}

/**
 * One check-then-act step, in the isolated world: nothing else of the page runs between the check
 * and the write, except the event handlers the write itself fires. Exported for its unit tests.
 */
export function step(el: Element, a: StepArg): Step {
  // This write's own record, in the isolated world the page cannot reach: the fields it began to
  // write, the fields that held the value already before it wrote one, a select's option before
  // its choice, and the field the page put in the place of one it took out. Each write starts a
  // record of its own, so nothing a person did between two sign-ins is taken for the tool's.
  const key = Symbol.for("turno.fill");
  interface Notes {
    wrote: WeakSet<Element>;
    held: WeakMap<Element, Element[]>;
    before: WeakMap<Element, { option: HTMLOptionElement | null; value: string; multiple: boolean }>;
    moved: WeakMap<Element, Element>;
  }
  const own = globalThis as unknown as Record<symbol, Map<string, Notes>>;
  own[key] ??= new Map();
  let record = own[key].get(a.op);
  if (!record) {
    record = { wrote: new WeakSet(), held: new WeakMap(), before: new WeakMap(), moved: new WeakMap() };
    own[key].set(a.op, record);
  }
  const doc = el.ownerDocument;
  const home = (a.doc as Document | undefined) ?? doc;
  const win = home.defaultView;
  const left = `the ${a.name} field left the page`;
  if (!win || !doc.defaultView) return { gone: "document", reason: left };
  const removed = !el.isConnected || home !== doc;
  if (removed && a.mode !== "clear") return { gone: "removed", reason: left };
  const origin = win.origin;
  if (!a.origins.includes(origin))
    return {
      reason: `the ${a.name} field is now in a frame of ${origin === "null" ? "an opaque origin (a sandboxed frame)" : origin}, not one of the site's origins (${a.origins.join(", ")})`,
    };
  // A same-origin top document is read whole; across origins, the browser lists the ancestors.
  let top: string | undefined;
  try {
    top = win.top?.origin;
  } catch {
    top = undefined;
  }
  if (top === undefined) {
    const ancestors = win.location.ancestorOrigins;
    const last = ancestors?.length ? ancestors[ancestors.length - 1] : undefined;
    top = last && last !== "null" ? last : undefined;
  }
  // The browser lists an ancestor as "null" when the frame's embedder sends no referrer, and for
  // an opaque top: then the origin read before the step decides, and with none known, nothing goes in.
  top ??= a.top;
  if (top === undefined || top === "null") return { reason: "the top-level page's origin could not be read" };
  if (!a.origins.includes(top))
    return { reason: `the page moved to ${top}, not one of the site's origins (${a.origins.join(", ")})` };
  const tag = el.tagName;
  const field = el as HTMLInputElement;
  /** The text fields of the field's document, open shadow roots included, that hold `value`, but the field. */
  const holding = (value: string): Element[] => {
    const found: Element[] = [];
    const walk = (root: Document | ShadowRoot) => {
      for (const f of root.querySelectorAll("input, textarea"))
        if (f !== el && (f as HTMLInputElement).value === value) found.push(f);
      for (const host of root.querySelectorAll("*")) if (host.shadowRoot) walk(host.shadowRoot);
    };
    walk(home);
    return found;
  };

  if (a.mode === "clear") {
    if (a.maybe && !record.wrote.has(el)) return { untouched: true };
    if (tag === "SELECT" && !removed) {
      // A choice goes back to the very option it had before (none, too), found by identity, not
      // by its place: a page may move the chosen option first.
      const prior = record.before.get(el);
      if (!prior) return { reason: `the option the ${a.name} field had before is not known` };
      const select = el as HTMLSelectElement;
      const { option } = prior;
      // A select that takes several options now keeps the choice beside the earlier one: its
      // selection is left as the page has it.
      if (select.multiple || prior.multiple)
        return { reason: `the ${a.name} field takes several options now, so its choice was not put back` };
      if (option && (![...select.options].includes(option) || option.value !== prior.value))
        return { reason: `the option the ${a.name} field had before is gone` };
      /** The whole selection is the earlier option alone, or none when there was none. */
      const back = () => {
        const chosen = [...select.options].filter((o) => o.selected);
        return option ? chosen.length === 1 && chosen[0] === option && option.value === prior.value : !chosen.length;
      };
      if (!back()) {
        select.selectedIndex = option ? [...select.options].indexOf(option) : -1;
        select.dispatchEvent(new Event("input", { bubbles: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return { empty: back() };
    }
    /** Empties a text field, whatever its type now; true when that held. */
    const empty = (target: Element): boolean => {
      if (target.tagName !== "INPUT" && target.tagName !== "TEXTAREA") return false;
      const input = target as HTMLInputElement;
      if (input.value !== "") {
        input.value = "";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return input.value === "";
    };
    if (!removed) return { empty: empty(el) };
    // The page took the field out (it may put it back): empty it, then the one field of the
    // document that holds what was written in its place, if there is exactly one, and it did not
    // hold that already before this tool wrote (a field the person filled with the same text).
    empty(el);
    let other = record.moved.get(el);
    if (!other) {
      const before = record.held.get(el);
      if (tag === "SELECT" || !a.value || !before) return { gone: "removed" };
      const now = holding(a.value).filter((f) => !before.includes(f));
      if (now.length !== 1) return { gone: "removed" };
      other = now[0]!;
      record.moved.set(el, other);
    }
    if (!other.isConnected || other.ownerDocument !== home) return { gone: "removed" };
    return { empty: empty(other) };
  }

  /** The element is still a field of the kind the value goes into, by the rules it was found by. */
  const fits = (): boolean => {
    const type = tag === "INPUT" ? (field.type || "text").toLowerCase() : "";
    const inSearch = type === "search" || !!el.closest('[role="search" i], search');
    const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
    switch (a.kind) {
      case "password":
        return type === "password";
      case "text":
        return ["text", "email", "tel", "number", "search", "url"].includes(type);
      case "secret":
        // A phone number or a postal code is never a secret's field, whatever its label says.
        return (
          !inSearch &&
          (type === "password" ||
            (type === "tel" && !autocomplete.some((t) => t === "tel" || t.startsWith("tel-") || t === "postal-code")))
        );
      case "choice":
        return (
          !inSearch &&
          ((tag === "INPUT" && ["text", "email", "tel", "number", "url"].includes(type)) || tag === "TEXTAREA")
        );
      default:
        return !inSearch && tag === "SELECT" && !(el as HTMLSelectElement).multiple;
    }
  };
  const misfit = `the ${a.name} field is no longer a field of its kind`;
  if (!fits()) return { reason: misfit };
  /** The element holds its document's focus, through open shadow roots. */
  const holds = () => {
    let active = doc.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active === el;
  };
  if (a.mode === "read") return {};
  if (a.mode === "check") return holds() ? {} : { reason: `the focus left the ${a.name} field` };
  const rect = el.getBoundingClientRect();
  const ready =
    rect.width > 0 &&
    rect.height > 0 &&
    win.getComputedStyle(el).visibility !== "hidden" &&
    !field.disabled &&
    !field.readOnly;
  if (!ready) return { notReady: true };
  if (a.mode === "select") {
    const select = el as HTMLSelectElement;
    const option =
      [...select.options].find((o) => o.value === a.value) ?? [...select.options].find((o) => o.label === a.value);
    if (!option) return { reason: `the ${a.name} field has no option for the stored value` };
    if (!record.before.has(el)) {
      const chosen = select.options[select.selectedIndex] ?? null;
      record.before.set(el, { option: chosen, value: chosen?.value ?? "", multiple: select.multiple });
    }
    record.wrote.add(el);
    option.selected = true;
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return { wrote: true };
  }
  field.focus();
  if (typeof field.select === "function") field.select();
  // The page's focus handlers ran: the field is checked again, its kind first (a password input
  // the page turned into a text field takes nothing).
  if (!el.isConnected || el.ownerDocument !== home) return { gone: "removed", reason: left };
  if (!fits()) return { reason: misfit };
  if (!holds()) return { reason: `the focus left the ${a.name} field` };
  // Before the first write: the other fields that hold the value already are never taken for
  // one the page puts in this field's place.
  if (a.value && !record.held.has(el)) record.held.set(el, holding(a.value));
  if (a.mode === "focus") return {};
  const value = a.value ?? "";
  if (field.value === "" && value === "") return {};
  record.wrote.add(el);
  const took = value ? doc.execCommand("insertText", false, value) : doc.execCommand("delete", false);
  // A page may format what it took (a mask, a code spread over several boxes, a maximum length):
  // the write failed only when the field refused it, left its document, changed its kind, or
  // holds nothing of a value that had some.
  if (!took || !el.isConnected || el.ownerDocument !== home || !fits() || (value !== "" && field.value === ""))
    return { wrote: true, reason: `the ${a.name} field did not take the value` };
  return { wrote: true };
}

/** A vault value was not written: its field moved, or did not take it, since the check. */
class FieldMoved extends VaultError {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ISOLATED = { isolatedContext: true } as never;

/** The frames of the page whose document's own origin is one of `origins` (a sandboxed frame's is "null"). */
export async function effectiveFrames(page: Page, origins: readonly string[]): Promise<Frame[]> {
  const out: Frame[] = [];
  for (const frame of page.frames()) {
    let byUrl: string;
    try {
      byUrl = new URL(frame.url()).origin;
    } catch {
      continue;
    }
    if (!origins.includes(byUrl)) continue;
    const own = await frame.evaluate(() => self.origin, undefined, ISOLATED).catch(() => undefined);
    if (own !== undefined && origins.includes(own)) out.push(frame);
  }
  return out;
}

/**
 * What emptying a field found: `untouched` (this tool never wrote into it), `empty` (it, or the one
 * field the page put in its place, read back empty twice), `kept` (the page put a value back),
 * `removed` (the page took it out, and no single field of its document holds what was written),
 * `document` (its document closed before it could be read) or `failed` (it could not be read).
 */
export type Cleared = "untouched" | "empty" | "kept" | "removed" | "document" | "failed";

const UNCHECKED: Record<Exclude<Cleared, "untouched" | "empty">, string> = {
  kept: "the page put a value back in it",
  removed: "the page took it out of its document, and no one field there holds what was written",
  document: "its document closed before it could be read",
  failed: "it could not be read",
};

/** How a result names a field this tool could not show to be empty; never its value. */
export function notEmptied(name: string, cleared: Cleared): string | undefined {
  return cleared === "untouched" || cleared === "empty"
    ? undefined
    : `the ${name} field may still hold its value (${UNCHECKED[cleared]})`;
}

/** A vault value's field, pinned to its element. */
export class SecretField {
  /** The write began (`maybe`: a write step that did not answer). */
  private written: boolean | "maybe" = false;
  /** What went in: a field the page puts in this one's place is found by it. */
  private value?: string;
  /** This write's record in the page (`StepArg.op`). */
  private readonly op = randomUUID();

  private constructor(
    private readonly handle: ElementHandle,
    private readonly page: Page,
    private readonly origins: readonly string[],
    /** How errors name the field: "password", "pin". */
    readonly name: string,
    private readonly kind: FieldKind,
    private readonly doc: JSHandle,
  ) {}

  /**
   * The document the field is in now, to tell later that it is still the same one: a form the
   * page rebuilds in that document is found again, a navigation is not.
   */
  static async documentOf(locator: Locator): Promise<JSHandle | undefined> {
    const handle = await locator.elementHandle({ timeout: 5_000 }).catch(() => undefined);
    const doc = await handle?.evaluateHandle((el) => el.ownerDocument, undefined, ISOLATED).catch(() => undefined);
    await handle?.dispose().catch(() => {});
    return doc ?? undefined;
  }

  /**
   * Pins the element the locator finds now, and checks it: in `doc` (when given), on one of the
   * origins, of its kind, and, with `admit`, still the field it was found as (a reason when not).
   */
  static async pin(
    locator: Locator,
    page: Page,
    origins: readonly string[],
    name: string,
    kind: FieldKind,
    doc?: JSHandle,
    admit?: (element: ElementHandle<Element>) => Promise<string | undefined>,
  ): Promise<SecretField> {
    const handle = await locator.elementHandle({ timeout: 5_000 }).catch(() => undefined);
    const home =
      doc ?? (await handle?.evaluateHandle((el) => el.ownerDocument, undefined, ISOLATED).catch(() => undefined));
    if (!handle || !home) throw new FieldMoved(`the ${name} field left the page; nothing more was filled`);
    const field = new SecretField(handle, page, origins, name, kind, home);
    await field.run("read");
    const why = admit ? await admit(handle) : undefined;
    if (why) throw new FieldMoved(`${why}; nothing more was filled`);
    return field;
  }

  private async raw(mode: StepArg["mode"], extra: Partial<StepArg> = {}): Promise<Step> {
    const top = extra.top ?? (await this.mainOrigin());
    const arg = {
      mode,
      kind: this.kind,
      origins: [...this.origins],
      name: this.name,
      op: this.op,
      ...extra,
      ...(top !== undefined ? { top } : {}),
      doc: this.doc,
    };
    // The document handle travels inside the argument; one from a document since replaced cannot.
    const result = (await this.handle.evaluate(step, arg as never, ISOLATED).catch(() => undefined)) as
      | Step
      | undefined;
    if (result) return result;
    // No answer: a document that closed is told from a read that failed.
    const open = await this.doc.evaluate((d) => !!(d as Document).defaultView, undefined, ISOLATED).catch(() => false);
    return { reason: `the ${this.name} field left the page`, unanswered: true, ...(open ? {} : { gone: "document" }) };
  }

  /** Runs one step and records a write it began; throws `FieldMoved` when its check failed. */
  private async run(mode: StepArg["mode"], extra: Partial<StepArg> = {}): Promise<Step> {
    const top = await this.top();
    const result = await this.raw(mode, { ...extra, top });
    if (result.wrote) this.written = true;
    else if (result.unanswered && (mode === "insert" || mode === "select") && !this.written) this.written = "maybe";
    if (result.reason) throw new FieldMoved(`${result.reason}; nothing more was filled`);
    return result;
  }

  /** The top-level document's own origin, read in its isolated world; undefined when it cannot be read. */
  private async mainOrigin(): Promise<string | undefined> {
    return await this.page
      .mainFrame()
      .evaluate(() => self.origin, undefined, ISOLATED)
      .catch(() => undefined);
  }

  /**
   * Checks the page's address and the top-level document's own origin; returns that origin, for
   * the step to go by when it cannot read it itself.
   */
  private async top(): Promise<string> {
    const where = `the site's origins (${this.origins.join(", ")})`;
    let byUrl: string;
    try {
      byUrl = new URL(this.page.url()).origin;
    } catch {
      byUrl = "another page";
    }
    if (!this.origins.includes(byUrl))
      throw new FieldMoved(`the page moved to ${byUrl}, not one of ${where}; nothing more was filled`);
    const own = await this.mainOrigin();
    if (own === undefined || own === "null")
      throw new FieldMoved("the top-level page's origin could not be read; nothing more was filled");
    if (!this.origins.includes(own))
      throw new FieldMoved(`the page moved to ${own}, not one of ${where}; nothing more was filled`);
    return own;
  }

  /** Each frame above the field has the focus on the frame that holds it, so keys reach the field's frame. */
  private async framesHoldFocus(): Promise<void> {
    let frame = await this.handle.ownerFrame().catch(() => null);
    for (let parent = frame?.parentFrame(); frame && parent; frame = parent, parent = parent.parentFrame()) {
      const element = await frame.frameElement().catch(() => undefined);
      const holds = await element
        ?.evaluate(
          (el) => {
            let active = el.ownerDocument?.activeElement ?? null;
            while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
            return active === el;
          },
          undefined,
          ISOLATED,
        )
        .catch(() => false);
      if (!holds)
        throw new FieldMoved(`the focus left the ${this.name} field for another frame; nothing more was filled`);
    }
  }

  /** A field that does not take text yet is waited for, as Playwright's fill waits for it. */
  private async whenReady(
    mode: "focus" | "insert" | "select",
    extra: Partial<StepArg>,
    timeout: number,
  ): Promise<Step> {
    const until = Date.now() + timeout;
    for (;;) {
      const result = await this.run(mode, extra);
      if (!result.notReady) return result;
      if (Date.now() >= until)
        throw new VaultError(`the ${this.name} field does not take a value (hidden, disabled or read-only)`);
      await sleep(100);
    }
  }

  /** Checks the field now; with `atFocus`, also that it holds the focus, through the frames above it. */
  async check(atFocus = false): Promise<void> {
    await this.run(atFocus ? "check" : "read");
    if (atFocus) await this.framesHoldFocus();
  }

  /** Writes the value into this element only, in one isolated step with its check (see above). */
  async fill(value: string, options?: Record<string, unknown>): Promise<void> {
    this.value = value;
    await this.whenReady("insert", { value }, timeoutOf(options));
  }

  /** Focuses the field and selects what it holds, so typing replaces it, and checks the focus. */
  async focus(options?: Record<string, unknown>): Promise<void> {
    await this.whenReady("focus", this.value !== undefined ? { value: this.value } : {}, timeoutOf(options));
    await this.framesHoldFocus();
  }

  /** Chooses the option whose value or label is `value`, in this element only. */
  async select(value: string): Promise<void> {
    await this.whenReady("select", { value }, 5_000);
  }

  /** Where humanize aims: the field's box, once it is scrolled into view. */
  async box(): Promise<{ x: number; y: number; width: number; height: number } | null> {
    await this.handle.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => {});
    return await this.handle.boundingBox().catch(() => null);
  }

  /** Clicks this element (not whatever a selector finds now), at `position` inside it. */
  async click(options: { position?: { x: number; y: number }; delay?: number; timeout?: number }): Promise<void> {
    await this.handle.click(options);
  }

  /**
   * Empties what this tool wrote here (a select goes back to its option before), whatever the
   * field's type is now, when it is still in its document on one of the origins; when the page
   * took it out, also the one field of that document that holds what was written. Reads it back a
   * moment later. Never throws; see `Cleared`.
   */
  async clear(): Promise<Cleared> {
    if (!this.written) return "untouched";
    const once = async (): Promise<Cleared> => {
      const result = await this.raw("clear", {
        ...(this.value !== undefined ? { value: this.value } : {}),
        ...(this.written === "maybe" ? { maybe: true } : {}),
      });
      if (result.untouched) return "untouched";
      if (result.gone) return result.gone;
      if (result.reason) return "failed";
      return result.empty ? "empty" : "kept";
    };
    const first = await once();
    if (first !== "empty") return first;
    await sleep(50);
    return await once();
  }

  /** The guard for a humanized fill of `value` into this field. */
  guard(value?: string): KeyGuard {
    if (value !== undefined) this.value = value;
    return {
      // Each key may begin the write: the field counts as written once its check held.
      beforeKey: async () => {
        await this.check(true);
        this.written = true;
      },
      fill: (value, options) => this.fill(value, options),
      focus: (options) => this.focus(options),
      box: () => this.box(),
      click: (options) => this.click(options),
    };
  }
}

function timeoutOf(options?: Record<string, unknown>): number {
  return typeof options?.timeout === "number" ? options.timeout : 5_000;
}
