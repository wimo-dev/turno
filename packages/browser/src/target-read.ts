import type { Page } from "patchright-core";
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
    if (!REF.test(target)) return await clickTargetOf(page, target);
    const known = await this.reads.get(page)?.get(target);
    if (known?.click) return known.click;
    return (await this.keep(page, target, readTarget(page, target, true)))?.click;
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
