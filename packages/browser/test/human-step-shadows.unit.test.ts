import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type StepReport, type StepView, humanStepOverlay } from "../src/human-step-overlay.js";

/**
 * Change waits (`--change-waits on`) with a selector: the open shadow roots the banner's document
 * watches, against a small stand-in for the page's DOM (no Chrome). Only what the page side uses
 * is here: a node tree with open and closed shadow roots, a tree walker, and a mutation observer
 * that reports added and removed children to the nodes it observes (and their subtrees), at the
 * next microtask. The same cases run in Chrome in human-step-chrome.test.ts.
 */

type Options = { childList?: boolean; subtree?: boolean };
type Rec = { type: "childList"; target: FakeNode; addedNodes: FakeNode[]; removedNodes: FakeNode[] };

let doc: FakeDocument;
const observers = new Set<FakeObserver>();

class FakeNode {
  parent: FakeNode | null = null;
  readonly children: FakeNode[] = [];
  constructor(readonly nodeType: number) {}
  get isConnected(): boolean {
    for (let n: FakeNode | null = this; n; n = n.parent ?? (n instanceof FakeShadow ? n.host : null))
      if (n === doc) return true;
    return false;
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      node.remove();
      node.parent = this;
      this.children.push(node);
      changed(this, [node], []);
    }
  }
  remove() {
    const parent = this.parent;
    if (!parent) return;
    parent.children.splice(parent.children.indexOf(this), 1);
    this.parent = null;
    changed(parent, [], [this]);
  }
}

class FakeShadow extends FakeNode {
  adoptedStyleSheets: unknown[] = [];
  constructor(readonly host: FakeElement) {
    super(11);
  }
}

class FakeElement extends FakeNode {
  shadowRoot: FakeShadow | null = null;
  className = "";
  textContent = "";
  private readonly attrs = new Map<string, string>();
  readonly style = {
    setProperty: (k: string, v: string) => this.attrs.set("style", `${this.attrs.get("style") ?? ""}${k}:${v};`),
  };
  constructor(readonly tagName: string) {
    super(1);
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  attachShadow(init: { mode: "open" | "closed" }) {
    const shadow = new FakeShadow(this);
    if (init.mode === "open") this.shadowRoot = shadow;
    return shadow;
  }
  addEventListener() {}
}

class FakeDocument extends FakeNode {
  constructor() {
    super(9);
  }
  get documentElement(): FakeElement | null {
    return (this.children[0] as FakeElement | undefined) ?? null;
  }
  createElement(tag: string) {
    return new FakeElement(tag.toUpperCase());
  }
  /** Elements only, in tree order, not into shadow roots: the page side visits those itself. */
  createTreeWalker(start: FakeNode) {
    const order: FakeNode[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.children) {
        order.push(c);
        walk(c);
      }
    };
    walk(start);
    let i = 0;
    return { currentNode: start, nextNode: () => order[i++] ?? null };
  }
}

class FakeObserver {
  readonly targets = new Map<FakeNode, Options>();
  queue: Rec[] = [];
  private due = false;
  constructor(private readonly callback: (records: Rec[]) => void) {
    observers.add(this);
  }
  observe(node: FakeNode, options: Options) {
    this.targets.set(node, options);
  }
  disconnect() {
    this.targets.clear();
    this.queue = [];
  }
  takeRecords() {
    return this.queue.splice(0);
  }
  /** Queues a record when `target` is observed, or under a node observed with its subtree. */
  notice(rec: Rec) {
    let seen = false;
    for (let n: FakeNode | null = rec.target; n && !seen; n = n.parent) {
      const o = this.targets.get(n);
      seen = o !== undefined && (n === rec.target || o.subtree === true);
    }
    if (!seen) return;
    this.queue.push(rec);
    if (this.due) return;
    this.due = true;
    queueMicrotask(() => {
      this.due = false;
      const records = this.takeRecords();
      if (records.length) this.callback(records);
    });
  }
}

function changed(target: FakeNode, addedNodes: FakeNode[], removedNodes: FakeNode[]) {
  for (const o of observers) o.notice({ type: "childList", target, addedNodes, removedNodes });
}

const observed = (node: FakeNode) => [...observers].some((o) => o.targets.has(node));
const view: StepView = {
  step: "s1",
  lang: "en",
  title: "T",
  instruction: "I",
  hint: "H",
  done: null,
  wake: { dom: true },
};
const read = (): StepReport => humanStepOverlay({ cmd: { op: "banner", view } });
/** Lets the records come (a microtask) and the version move (once per 16 ms). */
const settle = () => new Promise((res) => setTimeout(res, 40));
/** An element with an open shadow root, under `parent`. */
const openHost = (parent: FakeNode) => {
  const host = doc.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });
  parent.append(host);
  return { host, shadow };
};

describe("change waits: open shadow roots of removed hosts", () => {
  let body: FakeElement;
  beforeEach(() => {
    observers.clear();
    doc = new FakeDocument();
    const html = doc.createElement("html");
    doc.append(html);
    body = doc.createElement("body");
    html.append(body);
    vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal("document", doc);
    vi.stubGlobal("MutationObserver", FakeObserver);
    vi.stubGlobal("NodeFilter", { SHOW_ELEMENT: 1 });
    vi.stubGlobal("Node", { ELEMENT_NODE: 1, DOCUMENT_FRAGMENT_NODE: 11 });
  });
  afterEach(() => {
    humanStepOverlay({ cmd: { op: "remove" } });
    vi.unstubAllGlobals();
  });

  it("stops watching the shadow root of a host the page took out, and keeps the others", async () => {
    expect(read().shadow).toBe(false);
    const gone = openHost(body);
    const kept = openHost(body);
    await settle();
    expect(read().shadow).toBe(true);
    expect(observed(gone.shadow)).toBe(true);

    gone.host.remove();
    await settle();
    // Before any read (a read looks for shadow roots again): only the removed host's root was let go.
    expect(observed(gone.shadow)).toBe(false);
    expect(observed(kept.shadow)).toBe(true);
    let r = read();
    gone.shadow.append(doc.createElement("b"));
    await settle();
    // A change inside the removed host's shadow root is not a change of the page.
    expect(read().version).toBe(r.version);
    expect(observed(gone.shadow)).toBe(false);

    // The host still in the page is watched as before.
    r = read();
    kept.shadow.append(doc.createElement("b"));
    await settle();
    expect(read().version).toBe(r.version! + 1);
    expect(observed(kept.shadow)).toBe(true);

    kept.host.remove();
    await settle();
    expect(read().shadow).toBe(false);
  });

  it("watches a host again when the page puts it back in a later task", async () => {
    read();
    const host = openHost(body);
    await settle();
    expect(observed(host.shadow)).toBe(true);
    host.host.remove();
    await settle();
    expect(observed(host.shadow)).toBe(false);
    body.append(host.host);
    await settle();
    // Back in the page: watched from its own record, before any read.
    expect(observed(host.shadow)).toBe(true);
    const r = read();
    expect(r.shadow).toBe(true);
    host.shadow.append(doc.createElement("b"));
    await settle();
    expect(read().version).toBe(r.version! + 1);
  });

  it("with nested shadow roots, drops the inner root of a removed outer host and keeps those of the others", async () => {
    read();
    const nest = () => {
      const outer = doc.createElement("div");
      const outerShadow = outer.attachShadow({ mode: "open" });
      const inner = openHost(outerShadow);
      body.append(outer);
      return { outer, outerShadow, inner };
    };
    const gone = nest();
    const kept = nest();
    await settle();
    for (const n of [gone, kept]) {
      expect(observed(n.outerShadow)).toBe(true);
      expect(observed(n.inner.shadow)).toBe(true);
    }
    gone.outer.remove();
    await settle();
    expect(observed(gone.outerShadow)).toBe(false);
    expect(observed(gone.inner.shadow)).toBe(false);
    expect(observed(kept.outerShadow)).toBe(true);
    expect(observed(kept.inner.shadow)).toBe(true);
    let r = read();
    gone.inner.shadow.append(doc.createElement("b"));
    await settle();
    expect(read().version).toBe(r.version);
    r = read();
    kept.inner.shadow.append(doc.createElement("b"));
    await settle();
    expect(read().version).toBe(r.version! + 1);
  });

  it("does not watch a host added and taken out before the records came, nor one in a root replaced at once", async () => {
    read();
    const brief = openHost(body);
    brief.host.remove();
    // The page puts a host in the old root and replaces the root in the same task.
    const html = doc.documentElement!;
    const old = openHost(html);
    html.remove();
    doc.append(doc.createElement("html"));
    await settle();
    const r = read();
    expect(r.shown).toBe(true);
    expect(r.shadow).toBe(false);
    expect(observed(brief.shadow)).toBe(false);
    expect(observed(old.shadow)).toBe(false);
    brief.shadow.append(doc.createElement("b"));
    old.shadow.append(doc.createElement("b"));
    await settle();
    expect(read().version).toBe(r.version);
  });
});
