import { type ProbeFrame, unlessSilent } from "./frame-answer.js";
import type { ElementHandle, Frame, Page } from "patchright-core";
import { type Deadline, TargetReads, firstLine, notAnswered, within } from "./target-read.js";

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
 *   never kept in a flow and never sent to a natural language model, but the agent may fill them.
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
  return text.replace(
    /^(\s*- [^\n]*?\[ref=((?:f\d+)?e\d+)\](?: \[[^\]\n]*\])*):( .*)?$/gm,
    (line, head: string, ref: string, value: string | undefined) =>
      refs.has(ref) && value !== undefined ? `${head}: ${SENSITIVE_MARK}` : line,
  );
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

/** The refs of the sensitive fields among `fields`. */
function sensitiveRefs(fields: readonly PageField[]): Set<string> {
  return new Set(fields.filter((f) => sensitiveKind(f.kind) && f.ref && REF.test(f.ref)).map((f) => f.ref!));
}

/**
 * Makes every aria snapshot of `page` mask its sensitive fields: Playwright MCP takes the page
 * snapshot of a tool result with `page.ariaSnapshot` (or `ariaSnapshotJSON` in JSON mode), and
 * writes it to a file or puts it in the result right after. The fields are read after the
 * snapshot, so the refs are the ones it just gave; `onFields` hears them first (the host's
 * redactor learns the values, for the rest of the result). Undone with the returned function.
 */
export function maskSnapshots(page: Page, onFields: (fields: PageField[]) => void): () => void {
  type Snap = (options?: Record<string, unknown>) => Promise<unknown>;
  const target = page as unknown as { ariaSnapshot: Snap; ariaSnapshotJSON?: Snap };
  const text = target.ariaSnapshot;
  const json = target.ariaSnapshotJSON;
  const read = async (): Promise<Set<string>> => {
    const fields = await sensitiveFields(page).catch(() => [] as PageField[]);
    if (fields.length) onFields(fields);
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

/** Keys that put a character into the focused field (`a`, `Shift+A`), not `Enter` or `Tab`. */
export function typesCharacter(key: unknown): boolean {
  if (typeof key !== "string") return false;
  const last = key.split("+").pop() ?? "";
  return last.length === 1 && !/^(Control|Meta|Alt)\+/i.test(key);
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

/** The focused element of a frame, through open shadow roots; undefined when the frame has no focus. */
function focusedInfo(frame: Frame): Promise<FieldInfo | undefined> {
  return frame.evaluate(() => {
    if (!document.hasFocus()) return undefined;
    let el: Element | null = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (!el || (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA")) return undefined;
    return {
      type: ((el as HTMLInputElement).type || "").toLowerCase(),
      autocomplete: el.getAttribute("autocomplete") ?? "",
      name: el.getAttribute("name") ?? "",
      id: el.id,
    };
  });
}

/**
 * The text field that has the focus in one of `page`'s frames, `"none"` when no frame has one, or
 * `"unread"` when none that was read has one and a frame could not be read (its read failed, or it
 * did not answer): the focus may be in that frame.
 */
export async function focusedField(page: Page): Promise<FieldInfo | "none" | "unread"> {
  const main = page.mainFrame();
  let unread = false;
  for (const frame of page.frames()) {
    const read = () => focusedInfo(frame).catch(() => "unread" as const);
    const info =
      frame === main ? await read() : await unlessSilent(frame as unknown as ProbeFrame, read, "unread" as const);
    if (info === "unread") unread = true;
    else if (info) return info;
  }
  return unread ? "unread" : "none";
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
    tool === "browser_press_sequentially" ? typeof args.text === "string" && args.text : typesCharacter(args.key)
  ) {
    const main = page.mainFrame();
    for (const frame of page.frames()) {
      const read = () => focusedInfo(frame).catch(() => undefined);
      const info = frame === main ? await read() : await unlessSilent(frame as unknown as ProbeFrame, read, undefined);
      const value = (tool === "browser_press_sequentially" ? args.text : args.key) as string;
      const input = tool === "browser_press_sequentially" ? value : (value.split("+").at(-1) ?? "");
      const boxes = () => frame.evaluate(codeBoxes, input).catch(() => undefined);
      const blocked = await check(info, value, () =>
        frame === main ? boxes() : unlessSilent(frame as unknown as ProbeFrame, boxes, undefined),
      );
      if (blocked) return blocked;
    }
    return undefined;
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
  const pairs: [unknown, unknown][] =
    tool === "browser_type"
      ? [[args.target, args.text]]
      : tool === "browser_fill_form" && Array.isArray(args.fields)
        ? (args.fields as { target?: unknown; value?: unknown; type?: unknown }[])
            .filter((f) => TEXT_FIELD_TYPES.has(f.type as string))
            .map((f) => [f.target, f.value])
        : [];
  const out: string[] = [];
  for (const [target, value] of pairs) {
    if (typeof target !== "string" || typeof value !== "string" || !value) continue;
    if (also?.(value)) {
      out.push(value);
      continue;
    }
    const info = await targetInfo(page, target, reads);
    if (info && secretField(info)) out.push(value);
  }
  return out;
}
