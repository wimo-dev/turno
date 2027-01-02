import { type ProbeFrame, unlessSilent } from "./frame-answer.js";
import type { ElementHandle, Frame, Page } from "patchright-core";
import { type Deadline, TargetReads, cutByNavigation, firstLine, notAnswered, within } from "./target-read.js";

/**
 * Sensitive fields: the one classifier for the inputs whose value the model must never read
 * or write, shared by the host (snapshots, results, the refusal of `browser_type`), flow
 * recording and natural language actions.
 *
 * - `password` and `one-time code` are the sensitive fields: an input of type password, an
 *   `autocomplete` of `current-password`, `new-password` or `one-time-code`, or a name or id
 *   that reads like one (`password`, `passcode`, `otp`, `totp`, `2fa`, `mfa`, `oneTimeCode`). The
 *   host masks their values in every snapshot, hides them in every result, and refuses an agent
 *   that types into them by default.
 * - `card` and `secret` (a card number, a PIN, a field named like a token or a secret) are
 *   kept out of flows. Snapshots mask card fields, cc-* autocomplete fields and whole
 *   words matched by snapshotName. Flows use the broader SECRET_NAME rule.
 *   A card field is one with a `cc-` `autocomplete`, or one named like it (`cardnumber`,
 *   `card_number`, `ccNum`, `card-expiry`): either way it counts the same.
 *
 * The page is read once per frame (open shadow roots included); the values never leave this
 * process except as the redactor's placeholders.
 */

export type FieldKind = "password" | "one-time code" | "card" | "secret";

/** What the page says about an input, enough to classify it. */
export interface FieldInfo {
  type: string;
  autocomplete: string;
  name: string;
  id: string;
}

/** An input of the page with a value, as `pageFields` reads it. */
export interface PageField extends FieldInfo {
  value: string;
  /** The snapshot ref Playwright gave the element (`e12`, `f1e3`), when it is in a snapshot. */
  ref?: string;
  kind?: FieldKind;
}

/** What a masked value reads in a snapshot. */
export const SENSITIVE_MARK = "[sensitive field]";

const PASSWORD_AUTOCOMPLETE = /(^|\s)(current-password|new-password)(\s|$)/i;
const CODE_AUTOCOMPLETE = /(^|\s)one-time-code(\s|$)/i;
const CARD_AUTOCOMPLETE = /(^|\s)(cc-number|cc-csc|cc-exp(-month|-year)?)(\s|$)/i;
/** Broad on purpose: a flow never keeps what was typed into a field named like this. */
const SECRET_NAME = /pass(word|wd|code)?|pwd|otp|totp|2fa|mfa|(^|[^a-z])pin([^a-z]|$)|cvv|cvc|csc|secret|token|ssn/i;
const PASSWORD_WORD = /^(pass|pwd|passwd|passcode|passphrase)$|password/;
const CODE_WORDS = new Set(["otp", "totp", "hotp", "2fa", "mfa", "tfa", "onetime"]);
/** A card number or expiry by name, as one word or a few (`cardnumber`, `credit_card_number`, `ccExp`). */
const CARD_NAME =
  /^(credit|debit)?(card|cc)(number|num|no|nr|exp|expiry|expiration|expdate|expirationdate|expmonth|expyear)$|^(credit|debit)card$/;

/** The words of a name: `newPassword`, `new-password` and `new_password` are `new password`. */
export function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function nameKind(name: string): FieldKind | undefined {
  const words = wordsOf(name);
  if (words.some((w) => PASSWORD_WORD.test(w))) return "password";
  if (words.some((w) => CODE_WORDS.has(w))) return "one-time code";
  for (let i = 0; i + 1 < words.length; i++) if (words[i] === "one" && words[i + 1] === "time") return "one-time code";
  // A word alone or joined with the next one or two: `card number` and `credit card number` as `cardnumber`.
  for (let i = 0; i < words.length; i++)
    for (let n = 1; n <= 3 && i + n <= words.length; n++)
      if (CARD_NAME.test(words.slice(i, i + n).join(""))) return "card";
  return undefined;
}

/** The kind of a field, or undefined when its value is nobody's secret. */
export function fieldKind(info: FieldInfo): FieldKind | undefined {
  if (info.type.toLowerCase() === "password") return "password";
  if (PASSWORD_AUTOCOMPLETE.test(info.autocomplete)) return "password";
  if (CODE_AUTOCOMPLETE.test(info.autocomplete)) return "one-time code";
  if (CARD_AUTOCOMPLETE.test(info.autocomplete)) return "card";
  const named = nameKind(info.name) ?? nameKind(info.id);
  if (named) return named;
  return SECRET_NAME.test(`${info.name} ${info.id}`) ? "secret" : undefined;
}

/** A field whose typed value must never be stored (a flow, a natural language prompt). */
export function secretField(info: FieldInfo): boolean {
  return fieldKind(info) !== undefined;
}

function sensitiveKind(kind: FieldKind | undefined): kind is "password" | "one-time code" {
  return kind === "password" || kind === "one-time code";
}

/** Most fields read in one frame; a page with more is not a form anyone signs in with. */
const MAX_FIELDS = 500;

/** Every input and textarea of one frame with a value, open shadow roots included. */
function readFrame(frame: Frame): Promise<PageField[]> {
  return frame.evaluate((max: number) => {
    const out: {
      type: string;
      autocomplete: string;
      name: string;
      id: string;
      value: string;
      ref?: string;
    }[] = [];
    const skip = new Set(["checkbox", "radio", "submit", "button", "reset", "image", "file", "range", "color"]);
    const walk = (root: Document | ShadowRoot) => {
      for (const el of Array.from(root.querySelectorAll("*"))) {
        if (out.length >= max) return;
        if (el.shadowRoot) walk(el.shadowRoot);
        if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") continue;
        const field = el as HTMLInputElement;
        const type = (field.type || "").toLowerCase();
        if (!field.value || skip.has(type)) continue;
        // The ref Playwright's snapshot gave this element, so the host can mask that line.
        const ref = (el as unknown as { _ariaRef?: { ref?: unknown } })._ariaRef?.ref;
        out.push({
          type,
          autocomplete: field.getAttribute("autocomplete") ?? "",
          name: field.getAttribute("name") ?? "",
          id: field.id,
          value: field.value,
          ...(typeof ref === "string" ? { ref } : {}),
        });
      }
    };
    walk(document);
    return out;
  }, MAX_FIELDS);
}

/**
 * The inputs with a value in every frame of `page` and the kind of each: one evaluate per
 * frame, in parallel. A frame that cannot be read (navigating, detached) is skipped.
 */
export async function pageFields(page: Page): Promise<PageField[]> {
  const main = page.mainFrame();
  // A child frame that does not answer (`frame-answer.ts`) would hold the read for good: skipped.
  const frames = await Promise.all(
    page.frames().map((f) => {
      const read = () => readFrame(f).catch(() => [] as PageField[]);
      return f === main ? read() : unlessSilent(f as unknown as ProbeFrame, read, [] as PageField[]);
    }),
  );
  return frames.flat().map((f) => {
    const kind = fieldKind(f);
    return kind ? { ...f, kind } : f;
  });
}

/** The sensitive fields (`sensitiveKind`) of `page` that hold a value. */
export async function sensitiveFields(page: Page): Promise<PageField[]> {
  return (await pageFields(page)).filter((f) => sensitiveKind(f.kind));
}

const REF = /^(f\d+)?e\d+$/;

/**
 * An aria snapshot (`mode: "ai"`) with the value of each element in `refs` replaced by
 * `SENSITIVE_MARK`: `- textbox "Password" [ref=e6]: hunter2` reads
 * `- textbox "Password" [ref=e6]: [sensitive field]`, whatever the length of the value.
 */
export function maskSnapshot(text: string, refs: ReadonlySet<string>): string {
  if (!refs.size || !text) return text;
  let childIndent = -1;
  return text.replace(/^( *)- .*$/gm, (line, indent: string) => {
    if (indent.length < childIndent) childIndent = -1;
    if (indent.length === childIndent && line.startsWith("- text: ", childIndent))
      return `${indent}- text: ${SENSITIVE_MARK}`;
    const match = /^( *- '?[^\n]*?\[ref=((?:f\d+)?e\d+)\](?: \[[^\]\n]*\])*'?):( .*)?$/.exec(line);
    if (!match || !refs.has(match[2]!)) return line;
    if (match[3] !== undefined) return `${match[1]}: ${SENSITIVE_MARK}`;
    // A textbox with a separate placeholder renders its value as a text child.
    childIndent = indent.length + 2;
    return line;
  });
}

/** The same masking on the JSON form of an aria snapshot (`ariaSnapshotJSON`). */
export function maskSnapshotJSON<T>(json: T, refs: ReadonlySet<string>): T {
  if (!refs.size) return json;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const n = node as Record<string, unknown>;
    const out: Record<string, unknown> = { ...n };
    const masked = typeof n.ref === "string" && refs.has(n.ref);
    if (masked) {
      if ("text" in n) out.text = SENSITIVE_MARK;
      if ("value" in n) out.value = SENSITIVE_MARK;
    }
    if (Array.isArray(n.children))
      out.children = n.children.map((c) => (masked && typeof c === "string" ? SENSITIVE_MARK : walk(c)));
    return out;
  };
  return walk(json) as T;
}

const SNAPSHOT_NAME = new Set(["cvc", "cvv", "csc", "secret", "ssn"]);
const CONTACT_AUTOCOMPLETE = /(?:^|\s)(?:postal-code|email|tel|name|address-\S+|country)(?:\s|$)/i;

function snapshotName(name: string, autocomplete: string): boolean {
  // Split acronym runs such as APIToken before wordsOf handles camelCase and separators.
  const words = wordsOf(name.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2"));
  return (
    words.some((word) => SNAPSHOT_NAME.has(word)) ||
    words.at(-1) === "token" ||
    (words.includes("pin") && !CONTACT_AUTOCOMPLETE.test(autocomplete))
  );
}

function sensitiveRefs(fields: readonly PageField[]): Set<string> {
  const refs = new Set<string>();
  for (const f of fields) {
    if (!f.ref || !REF.test(f.ref)) continue;
    if (
      sensitiveKind(f.kind) ||
      f.kind === "card" ||
      /(?:^|\s)cc-\S+/i.test(f.autocomplete) ||
      snapshotName(f.name, f.autocomplete) ||
      snapshotName(f.id, f.autocomplete)
    )
      refs.add(f.ref);
  }
  return refs;
}

/**
 * Makes every aria snapshot of `page` mask its sensitive fields: Playwright MCP takes the page
 * snapshot of a tool result with `page.ariaSnapshot` (or `ariaSnapshotJSON` in JSON mode), and
 * writes it to a file or puts it in the result right after. The fields are read after the
 * snapshot so its refs match. `onFields` receives only password and one-time code fields
 * for the host's redactor. The returned function restores the original methods.
 */
export function maskSnapshots(page: Page, onFields: (fields: PageField[]) => void): () => void {
  type Snap = (options?: Record<string, unknown>) => Promise<unknown>;
  const target = page as unknown as { ariaSnapshot: Snap; ariaSnapshotJSON?: Snap };
  const text = target.ariaSnapshot;
  const json = target.ariaSnapshotJSON;
  const read = async (): Promise<Set<string>> => {
    const fields = await pageFields(page).catch(() => [] as PageField[]);
    const sensitive = fields.filter((f) => sensitiveKind(f.kind));
    if (sensitive.length) onFields(sensitive);
    return sensitiveRefs(fields);
  };
  target.ariaSnapshot = async (options) => {
    const out = (await text.call(page, options)) as string;
    return maskSnapshot(out, await read());
  };
  if (json)
    target.ariaSnapshotJSON = async (options) => {
      const out = await json.call(page, options);
      return maskSnapshotJSON(out, await read());
    };
  return () => {
    target.ariaSnapshot = text;
    if (json) target.ariaSnapshotJSON = json;
  };
}

/**
 * The modifier each key name the engine holds as one stands for (`Keyboard.down` holds a key whose
 * resolved key is a modifier): a side's name is its modifier, and `ControlOrMeta` is one of two.
 */
const MODIFIERS: ReadonlyMap<string, string> = new Map([
  ...["Alt", "Control", "Meta", "Shift"].flatMap((m) => [
    [m, m] as const,
    [`${m}Left`, m] as const,
    [`${m}Right`, m] as const,
  ]),
  ["ControlOrMeta", "Control"],
]);

/**
 * Keys of the engine's layout (US only) that write no text, whatever is held: any other key name is
 * taken to write, so its press waits for a read of the field (a read too many costs a few
 * milliseconds; one too few lets a character through). Enter writes no text into a field the
 * check reads, and Backspace and Delete erase. `AltGraph` is an ordinary key of that layout.
 */
const NO_TEXT =
  /^(Escape|Tab|Enter|NumpadEnter|Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown|Backspace|Delete|Insert|Clear|F([1-9]|1[0-9]|2[0-4])|CapsLock|NumLock|ScrollLock|PrintScreen|Pause|ContextMenu|AltGraph|Audio\w+|Media\w+)$/;

/**
 * Numpad keys that write their digit or `.` with Shift, and move or erase without it. They always
 * wait for a read: a Shift left down by an earlier call that failed mid-press (`Shift+NoSuchKey`)
 * is still held when the next call presses one alone.
 */
const NUMPAD_TEXT = /^Numpad([0-9]|Decimal)$/;

/** A key string split as the engine splits it (`Keyboard.press`): `Control++` is Control and `+`. */
function keyTokens(key: string): string[] {
  const tokens: string[] = [];
  let building = "";
  for (const char of key) {
    if (char === "+" && building) {
      tokens.push(building);
      building = "";
    } else building += char;
  }
  tokens.push(building);
  return tokens;
}

/** Clipboard shortcuts that copy or cut the focused selection. */
export function copiesText(key: unknown): boolean {
  if (typeof key !== "string") return false;
  const held = new Set<string>();
  for (const token of keyTokens(key)) {
    const modifier = MODIFIERS.get(token);
    if (modifier) held.add(modifier);
    else if ((held.has("Control") || held.has("Meta")) && /^(c|C|x|X|KeyC|KeyX)$/.test(token)) return true;
    else if (held.has("Control") && token === "Insert") return true;
    else if (held.has("Shift") && token === "Delete") return true;
  }
  return false;
}

/**
 * Whether a key string may write text into the focused field (`browser_press_key`,
 * `browser_keydown`). The engine holds each key of the string down in turn, resolving a side's
 * name (`ShiftLeft`) to its modifier, and a key writes its text unless a modifier other than Shift
 * is held (`Keyboard._keyDescriptionForString`): `a`, `Space` and `ShiftLeft+a` write,
 * `ControlLeft+a`, `Shift+Control+a` and `Alt+a` do not, in any order. A Numpad digit or `.` is
 * taken to write whatever is held (`NUMPAD_TEXT`). Paste writes too: Control or Meta with `v`, and
 * Shift with `Insert`. ArrowUp and ArrowDown can change a number input without typing text.
 * A key name that is not known to write nothing is taken to write.
 */
export function writesText(key: unknown): boolean {
  if (typeof key !== "string" || !key) return false;
  const held = new Set<string>();
  for (const token of keyTokens(key)) {
    const modifier = MODIFIERS.get(token);
    if (modifier) {
      held.add(modifier);
      continue;
    }
    if (NUMPAD_TEXT.test(token)) return true;
    const shift = held.has("Shift");
    const paste =
      ((held.has("Control") || held.has("Meta")) && !held.has("Alt") && /^(v|V|KeyV)$/.test(token)) ||
      (shift && held.size === 1 && token === "Insert");
    if (paste) return true;
    if (![...held].every((m) => m === "Shift")) continue;
    if (!NO_TEXT.test(token)) return true;
  }
  return false;
}

function typingLocator(page: Page, target: string) {
  return page.locator(REF.test(target) ? `aria-ref=${target}` : target);
}

/**
 * What tells a typed field's kind. With `reads`, the call's one read of the field (`target-read.ts`),
 * which each check before the action shares; the same four values either way.
 */
async function targetInfo(page: Page, target: string, reads?: TargetReads): Promise<FieldInfo | undefined> {
  // A shared read drops the second look `secretValues` used to take after the refusal's: a field
  // that turns into a password field between the two (in `beforeStock`'s awaits) and the action
  // is not seen again, so the value is typed into it unrefused and the trace records it (a saved
  // trace that holds a vault value is still deleted). That is the gap there always was
  // between the last read and the action: the refusal is decided at the first read, which still
  // happens before the action, as before.
  if (reads) {
    const info = (await reads.read(page, target))?.info;
    return info && { type: info.type, autocomplete: info.autocomplete, name: info.name, id: info.id };
  }
  const locator = typingLocator(page, target);
  return await locator
    .evaluate(
      (el: Element) => ({
        type: ((el as HTMLInputElement).type || "").toLowerCase(),
        autocomplete: el.getAttribute("autocomplete") ?? "",
        name: el.getAttribute("name") ?? "",
        id: el.id,
      }),
      undefined,
      { timeout: 2_000 },
    )
    .catch(() => undefined);
}

export type CodeWrite = { value: string; masked: string };

/** Project this write before an input handler can consume and clear the code. */
function codeBoxes(
  target: Element | string,
  args?: { value: string; writes?: [Element, string][] },
): PageField[] | undefined {
  let el = typeof target === "string" ? document.activeElement : target;
  while (typeof target === "string" && el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!(el instanceof HTMLInputElement) || el.maxLength !== 1) return undefined;
  const value = typeof target === "string" ? target : (args?.value ?? "");
  const form = el.form;
  const pending = new Map(args?.writes);
  const boxes: PageField[] = [];
  const visit = (field: Element) => {
    if (field instanceof HTMLInputElement && field.maxLength === 1 && field.form === form)
      boxes.push({
        type: field.type,
        autocomplete: field.getAttribute("autocomplete") ?? "",
        name: field.name,
        id: field.id,
        value: field === el ? value.slice(0, 1) : (pending.get(field)?.slice(0, 1) ?? field.value),
      });
    if (!form && field.shadowRoot) field.shadowRoot.querySelectorAll("*").forEach(visit);
  };
  if (form) Array.from(form.elements).forEach(visit);
  else el.ownerDocument.querySelectorAll("*").forEach(visit);
  return boxes;
}

/**
 * The `browser_fill_form` field types upstream fills with text (`locator.fill`). A checkbox or a
 * radio is checked, and a combobox picks an option of a `<select>` (Playwright's `selectOption`
 * refuses any other element): neither types text.
 */
const TEXT_FIELD_TYPES: ReadonlySet<string> = new Set(["textbox", "slider"]);

/** The stock tools that type text, and the arguments that say where. */
export const TYPING_TOOLS: ReadonlySet<string> = new Set([
  "browser_type",
  "browser_fill_form",
  "browser_press_key",
  "browser_press_sequentially",
  "browser_keydown",
]);

/**
 * The focused element of a document, through open shadow roots. `document.hasFocus()` is not read:
 * it is false whenever the window is not focused (headless, or in the background), and a frame can
 * say false while a frame inside it holds the focus, yet a key press goes down the chain of focused
 * elements all the same.
 */
function deepFocus(): Element | null {
  let el: Element | null = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

/**
 * Where a frame's focus is: a text field, `"frame"` when it is on a frame element (the keys go into
 * that frame), or `"none"`. Like `deepFocus`, it follows the focused element whatever
 * `document.hasFocus()` says.
 */
function focusIn(frame: Frame): Promise<FieldInfo | "frame" | "none"> {
  return frame.evaluate(() => {
    let el: Element | null = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (el && (el.tagName === "IFRAME" || el.tagName === "FRAME")) return "frame" as const;
    if (!el || (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA")) return "none" as const;
    return {
      type: ((el as HTMLInputElement).type || "").toLowerCase(),
      autocomplete: el.getAttribute("autocomplete") ?? "",
      name: el.getAttribute("name") ?? "",
      id: el.id,
    };
  });
}

/** A read of the focus chain that has to start again from the main frame (`keysGoTo`). */
class FocusMoved extends Error {}

/** How long after a "none" `keysGoTo` reads the focus once more, when its walk started again. */
const NONE_AGAIN_MS = 100;

/**
 * The frame whose element has the focus in `frame`, or null for a frame element that has no
 * document. Throws `FocusMoved` when the focus is no longer on a frame element: it moved since
 * `focusIn` read it.
 */
async function focusedChild(frame: Frame): Promise<Frame | null> {
  const handle = await frame.evaluateHandle(deepFocus);
  try {
    const child = await handle.asElement()?.contentFrame();
    if (child) return child;
    const onFrame = await handle.evaluate((el) => !!el && (el.tagName === "IFRAME" || el.tagName === "FRAME"));
    if (!onFrame) throw new FocusMoved();
    return null;
  } finally {
    void handle.dispose().catch(() => {});
  }
}

/**
 * Where the keys of a key press that writes text go: the focused text field and its frame, `"none"`
 * when the read confirms that no text field has the focus, or why it could not be read. It follows
 * the focus from the main frame down, one focused frame at a time, and reads no other frame. A
 * frame on the way that does not answer, or that has no document, stops the call. Once the field is
 * read, each frame above it is read again: when the focus moved meanwhile, or a navigation cut a
 * read, the walk starts again from the main frame, within the action's time.
 */
async function keysGoTo(
  page: Page,
  by: Deadline,
): Promise<{ frame: Frame; info: FieldInfo } | "none" | { unread: string }> {
  const late = { unread: notAnswered(by) };
  const silent = { unread: "the frame that has the focus did not answer" };
  const timely = async <T>(work: Promise<T>): Promise<T> => {
    const got = await within(work, by.until);
    if (got === "late") throw late;
    return got;
  };
  // A child frame that does not answer is not waited for: its read would wait with it for good.
  const ask = <T>(frame: Frame, read: () => Promise<T>): Promise<T> =>
    frame === page.mainFrame()
      ? timely(read())
      : timely(
          unlessSilent<T | "silent">(frame as unknown as ProbeFrame, read, "silent").then((got) => {
            if (got === "silent") throw silent;
            return got;
          }),
        );
  // After the walk started again (a frame went away, or the focus moved), a "none" is read once
  // more, NONE_AGAIN_MS later and within the call's deadline, before it counts. Each start again
  // earns that one more read.
  let restarted = false;
  let readAgain = false;
  for (;;) {
    if (Date.now() >= by.until) return late;
    try {
      const above: [Frame, Frame][] = [];
      let frame = page.mainFrame();
      let at = await ask(frame, () => focusIn(frame));
      while (at === "frame") {
        const parent = frame;
        const child = await ask(parent, () => focusedChild(parent));
        if (!child) return { unread: "the frame that has the focus has no document" };
        above.push([parent, child]);
        frame = child;
        at = await ask(frame, () => focusIn(child));
      }
      // The focus did not move between the reads: each frame above still has its child focused.
      for (const [parent, child] of above)
        if ((await ask(parent, () => focusedChild(parent))) !== child) throw new FocusMoved();
      if (at !== "none") return { frame, info: at };
      if (!restarted || readAgain) return "none";
      readAgain = true;
      await new Promise((resolve) => setTimeout(resolve, Math.min(NONE_AGAIN_MS, Math.max(0, by.until - Date.now()))));
    } catch (error) {
      if (error === late || error === silent) return error as { unread: string };
      restarted = true;
      readAgain = false;
      if (error instanceof FocusMoved) continue;
      if (page.isClosed()) return { unread: "its page closed" };
      if (cutByNavigation(error)) continue;
      return { unread: firstLine(error).replace(/^[\w.$]+: /, "") };
    }
  }
}

/**
 * The text field the keys of a key press go to, `"none"` when no text field has the focus, or
 * `"unread"` when the focus chain could not be read in time (`keysGoTo`, the same bounded walk):
 * the flow recorder's read, within the call's deadline.
 */
export async function focusedField(page: Page, by: Deadline): Promise<FieldInfo | "none" | "unread"> {
  const to = await keysGoTo(page, by);
  if (to === "none") return "none";
  return "unread" in to ? "unread" : to.info;
}

/**
 * The field kind that blocks a typing call, or undefined. When given, `onCode` collects values
 * going into one-time code fields and the check continues to look for password fields. `reads`
 * shares each field's read with the call's other checks (`target-read.ts`). Every field the call
 * names is looked for within the call's times (`by`), as the action would wait for it: one not
 * there is the action's own error, and one that cannot be read in time blocks the call (`unread`),
 * as it could take a password or a code. So does a read of a code field's boxes that fails.
 */
export async function typesIntoSensitive(
  page: Page,
  tool: string,
  args: Record<string, unknown>,
  by: Deadline,
  onCode?: (write: CodeWrite) => void,
  reads?: TargetReads,
): Promise<"password" | "one-time code" | { unread: string } | { error: string } | undefined> {
  const passwordNamed = (info: FieldInfo) => [info.name, info.id].some((name) => nameKind(name) === "password");
  const check = async (
    info: FieldInfo | undefined,
    value: string,
    readBoxes: () => Promise<PageField[] | undefined | { unread: string }>,
  ): Promise<"password" | "one-time code" | { unread: string } | undefined> => {
    const kind = info && fieldKind(info);
    if (kind !== "one-time code" || !onCode || !info) return sensitiveKind(kind) ? kind : undefined;
    if (passwordNamed(info)) return "password";
    const boxes = await readBoxes();
    if (boxes && "unread" in boxes) return boxes;
    const parts = boxes
      ?.filter((box) => fieldKind(box) === "one-time code" && !passwordNamed(box))
      .map((box) => box.value);
    const masked = parts ? (parts.every(Boolean) ? parts.join("") : "") : value;
    onCode({ value, masked });
    return undefined;
  };
  // Each element the call writes to, and the text it types there (none for a box it checks or an
  // option it picks): every one is judged before anything is written, the text ones checked too.
  const targets: { target: string; text?: string }[] = [];
  if (tool === "browser_type") {
    if (typeof args.target === "string" && typeof args.text === "string" && args.text)
      targets.push({ target: args.target, text: args.text });
  } else if (tool === "browser_fill_form") {
    if (Array.isArray(args.fields))
      for (const f of args.fields as { target?: unknown; value?: unknown; type?: unknown }[]) {
        if (typeof f.target !== "string") continue;
        if (!TEXT_FIELD_TYPES.has(f.type as string)) targets.push({ target: f.target });
        // A text field emptied with "" gets no text.
        else if (typeof f.value === "string" && f.value) targets.push({ target: f.target, text: f.value });
      }
  } else if (
    tool === "browser_press_sequentially" ? typeof args.text === "string" && args.text : writesText(args.key)
  ) {
    const value = (tool === "browser_press_sequentially" ? args.text : args.key) as string;
    // Tab moves the focus as the keys are held, so a key after it writes into a field read too
    // early: the check reads the field before the call, and refuses the two together.
    if (tool !== "browser_press_sequentially" && keyTokens(value).includes("Tab"))
      return {
        error: `${tool} was not run: "${value}" moves the focus with Tab and writes text in one press, and the field the text goes to cannot be read before it. Press them in two calls: the Tab first, then the keys that write. Nothing was pressed.`,
      };
    const last = keyTokens(value).at(-1) ?? "";
    const input = tool === "browser_press_sequentially" ? value : last === "Space" ? " " : last;
    // The field the keys go to, read within the action's time: a read that fails is not a field
    // found harmless.
    const to = await keysGoTo(page, by);
    if (to === "none") return undefined;
    if ("unread" in to) return to;
    const { frame } = to;
    const boxes = async () => {
      const read = (): Promise<PageField[] | undefined | "silent"> => frame.evaluate(codeBoxes, input);
      const asked = frame === page.mainFrame() ? read() : unlessSilent(frame as unknown as ProbeFrame, read, "silent");
      const got = await within(asked, by.until).catch((error: unknown) => ({ unread: firstLine(error) }));
      if (got === "late") return { unread: notAnswered(by) };
      return got === "silent" ? { unread: "the frame that has the focus did not answer" } : got;
    };
    return await check(to.info, value, boxes);
  }
  // Every field is looked for from the call's start: each has the same time to show, not its own.
  const shared = reads ?? new TargetReads();
  const judged = await Promise.all(targets.map(({ target }) => shared.judge(page, target, false, by)));
  const texts: { target: string; value: string; info: FieldInfo }[] = [];
  for (const [index, one] of judged.entries()) {
    // A field that is not there, or that the page does not let be read: nothing is written.
    if (!("read" in one)) return one;
    const { target, text } = targets[index]!;
    if (text === undefined) continue;
    const read = one.read.info;
    if (!read) return { unread: "the page did not let it be read" };
    texts.push({
      target,
      value: text,
      info: { type: read.type, autocomplete: read.autocomplete, name: read.name, id: read.id },
    });
  }
  const unanswered = { unread: notAnswered(by) };
  const failed = (error: unknown) => ({ unread: firstLine(error) });
  const until = () => Math.max(1, by.until - Date.now());
  // The fields of a form in one frame, so the boxes of one code read the values the call writes.
  const codes = onCode && texts.length > 1 && texts.some(({ info }) => fieldKind(info) === "one-time code");
  const batch: { value: string; handle?: ElementHandle<Element>; frame?: Frame }[] = codes
    ? await Promise.all(
        texts.map(async ({ target, value }) => {
          const asked = typingLocator(page, target).elementHandle({ timeout: until() });
          const handle = await within(asked, by.until).catch(failed);
          // One that comes too late is let go.
          if (handle === "late")
            void asked.then(
              (late) => late.dispose(),
              () => {},
            );
          if (handle === "late" || "unread" in handle) return { value };
          const frame = await within(handle.ownerFrame(), by.until).catch(() => null);
          return frame && frame !== "late" ? { value, handle, frame } : { value, handle };
        }),
      )
    : [];
  try {
    for (const [index, { target, value, info }] of texts.entries()) {
      const entry = batch[index];
      // Without its element and its frame, the boxes of a code could not be read with the values
      // the call writes into them.
      if (codes && !(entry?.handle && entry.frame)) return { unread: "the page did not let its fields be read" };
      const writes = batch.flatMap(({ handle, frame, value }) =>
        handle && frame && frame === entry?.frame ? [[handle, value] satisfies [ElementHandle, string]] : [],
      );
      const boxes = async () => {
        const read = await within(
          entry?.handle
            ? entry.handle.evaluate(codeBoxes, { value, writes })
            : typingLocator(page, target).evaluate(codeBoxes, { value }, { timeout: until() }),
          by.until,
        ).catch(failed);
        return read === "late" ? unanswered : read;
      };
      const blocked = await check(info, value, boxes);
      if (blocked) return blocked;
    }
    return undefined;
  } finally {
    await Promise.all(batch.map(({ handle }) => handle?.dispose().catch(() => undefined)));
  }
}

/**
 * What the agent reads when the field a call types into could not be read (`TargetReads.judge`):
 * it could take a password or a code, so nothing is typed into it.
 */
export function unreadFieldRefusal(tool: string, why: string): string {
  return `${tool} was not run: the check for password and code fields could not read the field it types into (${why}), and nothing is typed into a field it has not checked. Nothing was typed. Look at the page with browser_snapshot, then type again once it answers.`;
}

/** Whether a call names an element to act on: a `target`, or one of `browser_fill_form`'s fields. */
export function namesTarget(args: Record<string, unknown>): boolean {
  if (typeof args.target === "string") return true;
  return Array.isArray(args.fields) && args.fields.some((f) => typeof (f as { target?: unknown })?.target === "string");
}

/** What the agent reads when a check has no page to read the target of its call on: nothing ran. */
export function noPageRefusal(tool: string): string {
  return `${tool} was not run: there is no page to check its target on. Open one with browser_navigate or browser_tabs, then call it again.`;
}

/** The error of a typing call into a sensitive field. */
export function sensitiveRefusal(tool: string, kind: "password" | "one-time code"): string {
  return `${tool} was refused: that field takes a ${kind}, and the agent never types one. Ask the person to type it (with browser_request_human, if this server offers it), or sign in with browser_login and a vault entry for this site; a flow replay can type one passed as keychain:<item>.`;
}

function* textInputs(tool: string, args: Record<string, unknown>): Generator<[string, string]> {
  const pairs: [unknown, unknown][] =
    tool === "browser_type"
      ? [[args.target, args.text]]
      : tool === "browser_fill_form" && Array.isArray(args.fields)
        ? (args.fields as { target?: unknown; value?: unknown; type?: unknown }[])
            .filter((f) => TEXT_FIELD_TYPES.has(f.type as string))
            .map((f) => [f.target, f.value])
        : [];
  for (const [target, value] of pairs)
    if (typeof target === "string" && typeof value === "string" && value) yield [target, value];
}

/** The first classified field that a type or fill step would write to. */
export async function secretInputKind(
  page: Page,
  tool: string,
  args: Record<string, unknown>,
): Promise<FieldKind | undefined> {
  for (const [target] of textInputs(tool, args)) {
    const info = await targetInfo(page, target);
    const kind = info && fieldKind(info);
    if (kind) return kind;
  }
  return undefined;
}

/**
 * The values `browser_type` or `browser_fill_form` would put into secret fields (`secretField`),
 * or that `also` tells as secret wherever they go (a vault value), so a recording can stop its
 * trace first. `reads` shares each field's read with the call's other checks (`target-read.ts`).
 */
export async function secretValues(
  page: Page,
  tool: string,
  args: Record<string, unknown>,
  also?: (value: string) => boolean,
  reads?: TargetReads,
): Promise<string[]> {
  const out: string[] = [];
  for (const [target, value] of textInputs(tool, args)) {
    if (also?.(value)) {
      out.push(value);
      continue;
    }
    const info = await targetInfo(page, target, reads);
    if (info && secretField(info)) out.push(value);
  }
  return out;
}
