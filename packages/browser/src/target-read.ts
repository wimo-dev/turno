import type { Locator, Page } from "patchright-core";
import { seenInPage } from "./fingerprint.js";
import { type ClickTarget, clickTargetOf, readClickTarget } from "./last-click.js";

/** What the page says about an element, for its locators and to tell a secret field. */
export interface ElementInfo {
  tag: string;
  type: string;
  autocomplete: string;
  name: string;
  id: string;
  text: string;
  css: string;
}

/**
 * What the page says about an element, for its locators and to tell a secret field. Runs in the
 * page (a locator's evaluate, or teach mode's isolated world): it must stay self-contained.
 */
export function elementInfoInPage(el: Element): ElementInfo {
  const input = el as HTMLInputElement;
  const esc = (v: string) => CSS.escape(v);
  const unique = (sel: string) => {
    try {
      return el.ownerDocument.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  };
  let css = "";
  const name = el.getAttribute("name");
  if (el.id && unique(`#${esc(el.id)}`)) css = `#${esc(el.id)}`;
  else if (name && unique(`${el.localName}[name="${esc(name)}"]`)) css = `${el.localName}[name="${esc(name)}"]`;
  else {
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && node.localName !== "html") {
      if (node.id && unique(`#${esc(node.id)}`)) {
        parts.unshift(`#${esc(node.id)}`);
        break;
      }
      const tag: string = node.localName;
      const parent: Element | null = node.parentElement;
      const same = parent ? Array.from(parent.children).filter((c) => c.localName === tag) : [];
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
      node = parent;
    }
    css = parts.join(" > ");
  }
  // What an editable element says is what was typed into it: never a locator.
  const text = (el as HTMLElement).isContentEditable ? "" : (el.textContent ?? "").trim().replace(/\s+/g, " ");
  return {
    tag: el.localName,
    type: (input.type || "").toLowerCase(),
    autocomplete: el.getAttribute("autocomplete") ?? "",
    name: name ?? "",
    id: el.id,
    text: text.length <= 80 ? text : "",
    css,
  };
}

/** One read of a call's target: what each check before the action needs of the element. */
export interface TargetRead {
  /** Its locators' input and what tells a secret field (`elementInfoInPage`). */
  info?: ElementInfo;
  /** Its fingerprint's input (`seenInPage`). */
  seen?: ReturnType<typeof seenInPage>;
  /** What the last-click rule reads (`readClickTarget`), when the read was asked for it. */
  click?: ClickTarget;
  /** The target matched this element alone when it was read (a check's read, `TargetReads.judge`). */
  only?: boolean;
}

const REF = /^(f\d+)?e\d+$/;

/** The locator a target names: a snapshot ref, or a selector the agent wrote. Strict, as every reader's was. */
function targetLocator(page: Page, target: string) {
  return page.locator(REF.test(target) ? `aria-ref=${target}` : target);
}

let readSource: ((el: Element, click: boolean) => TargetRead) | undefined;

/**
 * The page function of a read: each part as its own function computes it, so the parts are the
 * same as separate reads gave. A part that throws is left out, as its own read failed alone.
 * Built from the parts' sources, since a page function cannot call a function of this module.
 */
function readInPage(): (el: Element, click: boolean) => TargetRead {
  if (readSource) return readSource;
  const source = `(el, click) => {
    const part = (read) => { try { return read(el); } catch { return undefined; } };
    return {
      info: part(${elementInfoInPage.toString()}),
      seen: part(${seenInPage.toString()}),
      ...(click ? { click: part(${readClickTarget.toString()}) } : {}),
    };
  }`;
  const fn = (): TargetRead => {
    throw new Error("runs in the page only");
  };
  // Playwright sends a page function as its source (`String(fn)`).
  fn.toString = () => source;
  readSource = fn;
  return fn;
}

async function readTarget(page: Page, target: string, click: boolean): Promise<TargetRead | undefined> {
  try {
    return await targetLocator(page, target).evaluate(readInPage(), click, { timeout: 2_000 });
  } catch {
    return undefined; // not on the page in time, or a selector that does not parse
  }
}

/**
 * How the read a check must have before its action ended (`TargetReads.judge`). Only `read` lets
 * the action run: a check that could not judge its target stops the call.
 * - `read`: the element, read;
 * - `error`: the target names nothing to act on: a selector that matches nothing within
 *   `SHOW_MS` (with the action's own words), a ref not on the page, or one Playwright rejects
 *   (a selector that does not parse, one that matches several elements where one is needed);
 * - `unread`: the element is there, or may be, but the page gave no read of it within the action's
 *   time, and why.
 */
export type Judged = { read: TargetRead } | { error: string } | { unread: string };

/** How long a target the agent named has to show on the page, as the check waited before. */
export const SHOW_MS = 2_000;

/** Upstream's action timeout when `--timeout-action` does not set one. */
export const DEFAULT_ACTION_TIMEOUT_MS = 5_000;

/**
 * The times of one call's checks, counted once from its start and shared by every read they make:
 * the target the call names has until `showBy` to show, and the page until `until` (the action's
 * timeout) to answer a read sent in time.
 */
export interface Deadline {
  readonly showBy: number;
  readonly until: number;
  /** The action's timeout, for the words of a refusal. */
  readonly ms: number;
}

/** The checks' times for a call that starts now, with the action's timeout `timeoutMs`. */
export function deadlineIn(timeoutMs: number, from = Date.now()): Deadline {
  return { showBy: from + Math.min(SHOW_MS, timeoutMs), until: from + timeoutMs, ms: timeoutMs };
}

/** What `unread` says when the page did not answer a read within the action's time. */
export function notAnswered(by: Deadline): string {
  return `the page did not answer within ${Math.round(by.ms / 100) / 10} s`;
}

/** How long the first look waits for its target (`judgeTarget`). */
const FIRST_LOOK_MS = 100;

/** Playwright's error for a strict locator that matched several elements. */
const STRICT_ERROR = /strict mode violation/;

const timedOut = (error: unknown) => (error as Error | undefined)?.name === "TimeoutError";

/** How long the check waits between two looks for a selector that is not on the page yet. */
const LOOK_AGAIN_MS = [20, 50, 100, 100, 250];

/** Errors of a read a navigation cut, as Playwright words them: the target is read again on the new page. */
const CUT_ERROR =
  /^[\w.$]+: (Execution context was destroyed|Frame was detached|Element is not attached to the DOM|Target page, context or browser has been closed)/;

/** The first line of an error's message. */
export const firstLine = (error: unknown) => String(error instanceof Error ? error.message : error).split("\n")[0]!;

/** Whether `error` is a read a navigation cut (`CUT_ERROR`). */
export const cutByNavigation = (error: unknown) => CUT_ERROR.test(firstLine(error));

/** What the action itself says of a target that names nothing on the page (upstream's own words). */
function notFound(target: string): string {
  return REF.test(target)
    ? `Ref ${target} not found in the current page snapshot. Try capturing new snapshot.`
    : `"${target}" does not match any elements.`;
}

/**
 * `work`, or `late` once `until` passes first. A value that settles after `until` is `late` too,
 * whichever the race saw first.
 */
export async function within<T>(work: Promise<T>, until: number): Promise<T | "late"> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), Math.max(0, until - Date.now()));
  });
  try {
    const won = await Promise.race([work, late]);
    return Date.now() > until ? "late" : won;
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** What one look at the page gives: how many elements the target matches, and the one read. */
interface Look {
  count: number;
  read?: TargetRead;
}

let lookSource: ((els: Element[], arg: { click: boolean; strict: boolean }) => Look) | undefined;

/**
 * The page function of one look (`page.$$eval`): the matches of a target, and the read of the one
 * the action takes (the first for a click, the only one for a strict target). One round trip, and
 * no wait of its own: the check decides when to look again.
 */
function lookInPage(): (els: Element[], arg: { click: boolean; strict: boolean }) => Look {
  if (lookSource) return lookSource;
  const read = readInPage().toString();
  const source = `(els, arg) => {
    if (!els.length || (arg.strict && els.length > 1)) return { count: els.length };
    return { count: els.length, read: { ...(${read})(els[0], arg.click), only: els.length === 1 } };
  }`;
  const fn = (): Look => {
    throw new Error("runs in the page only");
  };
  fn.toString = () => source;
  lookSource = fn;
  return fn;
}

/**
 * Reads `target` for a check before an action, within the call's times (`Deadline`). A selector
 * is looked for until `showBy`: the first look is Playwright's own read, bounded so the next look
 * still goes out in time, and the ones after it are single looks with no wait in the page. One
 * that is not there then gets the action's own error, and no action. A ref's first lookup is a
 * single look, as the action resolves it. No look is sent after `showBy`, the first one included.
 * A look sent in time that the page answers late (a busy main thread) is read and judged when it
 * answers, as the page shows it then, up to `until`; past it the check gives up (`unread`). A
 * navigation that cuts a selector's look before `showBy` reads the selector again on the new page;
 * a ref cut by a navigation is refused (`unread`).
 *
 * Nothing it starts outlives it but one script on a page that does not answer, which ends when
 * the page answers or closes.
 */
async function judgeTarget(page: Page, target: string, click: boolean, by: Deadline): Promise<Judged> {
  const ref = REF.test(target);
  const selector = ref ? `aria-ref=${target}` : target;
  // A selector the agent wrote is clicked on its first match (`clickTargetOf`); any other target
  // is strict, as the action's locator is.
  const arg = { click, strict: !(click && !ref) };
  const judged = (read: TargetRead): Judged =>
    // The rule's own part threw in the page: nothing to judge the click by.
    click && !read.click ? { unread: "the page did not let it be read" } : { read };
  // The first look is Playwright's own read, one round trip for a target that is there, bounded so
  // that the look after it is still sent in time. Only its answer within that bound is taken.
  const firstLook = async (): Promise<Look | undefined> => {
    const timeout = Math.max(1, Math.min(FIRST_LOOK_MS, by.showBy - Date.now()));
    const read = (locator: Locator) => within(locator.evaluate(readInPage(), click, { timeout }), by.until);
    try {
      const one = await read(targetLocator(page, target));
      return one === "late" ? undefined : { count: 1, read: { ...one, only: true } };
    } catch (error) {
      if (timedOut(error)) return undefined;
      // Several matches: a click takes the first, as the action does.
      if (!(click && !ref && STRICT_ERROR.test(firstLine(error)))) throw error;
    }
    try {
      const first = await read(page.locator(target).first());
      return first === "late" ? undefined : { count: 2, read: first };
    } catch (error) {
      if (timedOut(error)) return undefined;
      throw error;
    }
  };
  for (let looks = 0; ; looks++) {
    // No look is sent after the time to show, the first one included.
    if (Date.now() >= by.showBy) return { error: notFound(target) };
    try {
      // A ref's first lookup is one look, with no wait in it, as the action resolves it.
      const fast = looks === 0 && !ref ? await firstLook() : undefined;
      if (fast) return judged(fast.read!);
      if (looks === 0 && !ref && Date.now() >= by.showBy) return { error: notFound(target) };
      const look = await within(page.$$eval(selector, lookInPage(), arg), by.until);
      if (look === "late") return { unread: notAnswered(by) };
      if (look.read) return judged(look.read);
      if (look.count > 1)
        return {
          error: `strict mode violation: "${target}" resolved to ${look.count} elements, and the action takes one`,
        };
      if (ref || Date.now() >= by.showBy) return { error: notFound(target) };
      await sleep(Math.min(LOOK_AGAIN_MS[Math.min(looks, LOOK_AGAIN_MS.length - 1)]!, by.showBy - Date.now()));
    } catch (error) {
      if (page.isClosed()) return { unread: "its page closed" };
      if (cutByNavigation(error)) {
        // A ref names an element of the page that went; a selector the new page has not shown in time.
        if (ref || Date.now() >= by.showBy) return { unread: "a navigation replaced the page as it was read" };
        continue;
      }
      // Playwright's own refusal of the target (a selector that does not parse): the action would
      // give it too; the check gives it instead, and nothing runs.
      return { error: firstLine(error).replace(/^[\w.$]+: /, "") };
    }
  }
}

/**
 * The reads of one stock call's targets, so each check before the action (the last-click rule,
 * the sensitive-field refusal, the secret values a recording hides, the flow capture) reads an
 * element once instead of once each: one page round trip per target. One object per stock call,
 * made where the call starts and handed down, so nothing it holds outlives the call or reaches
 * another call (a batch step, a concurrent call on a shared tab).
 *
 * Only a read that found the element is kept: a read that missed is tried again by the next
 * reader, as each reader's own read was.
 */
export class TargetReads {
  private readonly reads = new WeakMap<Page, Map<string, Promise<TargetRead | undefined>>>();
  private by: Deadline | undefined;

  /** What the last-click check judged a selector's click by (its first match), for the flow capture. */
  private readonly clicks = new WeakMap<Page, Map<string, ClickTarget>>();

  /** The call's one time (`Deadline`): the first asked for is kept, so each read of the call shares it. */
  deadline(timeoutMs: number): Deadline {
    this.by ??= deadlineIn(timeoutMs);
    return this.by;
  }

  /** The element a target names: its info and its fingerprint's input. */
  read(page: Page, target: string): Promise<TargetRead | undefined> {
    return this.reads.get(page)?.get(target) ?? this.keep(page, target, readTarget(page, target, false));
  }

  /**
   * What `browser_click` would click (`clickTargetOf`). A ref's read is the flow capture's too. A
   * selector the agent wrote is read as before, on its first match: the capture's read of it is
   * strict, so it cannot stand for this one.
   */
  async click(page: Page, target: string): Promise<ClickTarget | undefined> {
    if (!REF.test(target)) return this.clicks.get(page)?.get(target) ?? (await clickTargetOf(page, target));
    const known = await this.reads.get(page)?.get(target);
    if (known?.click) return known.click;
    return (await this.keep(page, target, readTarget(page, target, true)))?.click;
  }

  /**
   * The read a check must have before the action runs (`Judged`): `click` for the last-click rule,
   * within the call's times (`Deadline`). A read found is kept for the other checks as `read`
   * keeps one. A selector's read for a click is of its first match: it is kept as the click's
   * (`click`), and as the strict read only when it was the one match.
   */
  async judge(page: Page, target: string, click: boolean, by: Deadline): Promise<Judged> {
    const ref = REF.test(target);
    const shared = !click || ref;
    if (shared) {
      const known = await this.reads.get(page)?.get(target);
      if (known && (!click || known.click)) return { read: known };
    }
    const judged = await judgeTarget(page, target, click, by);
    if ("read" in judged) {
      const { read } = judged;
      if (shared || read.only) this.keep(page, target, Promise.resolve(read));
      if (click && !ref && read.click) {
        const map = this.clicks.get(page) ?? new Map<string, ClickTarget>();
        this.clicks.set(page, map);
        map.set(target, read.click);
      }
    }
    return judged;
  }

  private keep(page: Page, target: string, read: Promise<TargetRead | undefined>): Promise<TargetRead | undefined> {
    const map = this.reads.get(page) ?? new Map<string, Promise<TargetRead | undefined>>();
    this.reads.set(page, map);
    map.set(target, read);
    void read.then((found) => {
      if (!found && map.get(target) === read) map.delete(target);
    });
    return read;
  }
}
