import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { applyDriverPatches, DRIVER_FILE } from "../src/driver-patches/format.js";
import { DRIVER_PATCHES } from "../src/driver-patches/index.js";
import { STABLE_REFS } from "../src/driver-patches/stable-refs.js";

const here = dirname(fileURLToPath(import.meta.url));
const requireFromPackage = createRequire(join(here, "..", "package.json"));
const driverPath = realpathSync(requireFromPackage.resolve(`${DRIVER_FILE.package}/lib/coreBundle`));

/** The injected script: the single-quoted string literal that holds computeAriaRef(). */
function injectedScript(bundle: string): string {
  const at = bundle.indexOf("function computeAriaRef(");
  const start = bundle.lastIndexOf("= '", at) + 2;
  let end = start + 1;
  while (bundle[end] !== "'") end += bundle[end] === "\\" ? 2 : 1;
  return new Function(`return ${bundle.slice(start, end + 1)};`)() as string;
}

/** A top-level function of the script, from its declaration to the next top-level line. */
function topLevel(script: string, head: string): string {
  const start = script.indexOf(head);
  expect(start).toBeGreaterThan(-1);
  const end = script.indexOf("\n}\n", start);
  return script.slice(start, end + 2);
}

interface FakeElement {
  isConnected: boolean;
  ownerDocument: object;
  _ariaRef?: { role: string; name: string; ref: string };
}

/** computeAriaRef(), the table and the aria-ref engine of the patched script, run on plain objects. */
function patchedRefs() {
  const script = injectedScript(applyDriverPatches(readFileSync(driverPath, "utf8"), [STABLE_REFS]).source);
  const counter = script.slice(script.indexOf("var lastRef = 0;"), script.indexOf("function toInternalOptions("));
  const compute = topLevel(script, "function computeAriaRef(ariaNode, options) {");
  const engineStart = script.indexOf("  _createAriaRefEngine() {");
  const engine = script.slice(engineStart, script.indexOf("\n  _createAriaTemplateEngine() {", engineStart));
  return new Function(
    `const ariaNodeElement = (node) => node.element;
${counter}
${compute}
const engineFor = (document, last) => ({ document, _lastAriaSnapshotForQuery: last, ${engine.trim()} })._createAriaRefEngine();
return { computeAriaRef, turnoRefLookup, turnoSweepRefs, engineFor, size: () => turnoRefs.size };`,
  )() as {
    computeAriaRef(node: object, options: object): void;
    turnoRefLookup(ref: string, document: object): FakeElement[];
    turnoSweepRefs(budget: number): void;
    engineFor(
      document: object,
      last: { info: Map<string, { element: FakeElement }> } | undefined,
    ): { queryAll(root: object, selector: string): FakeElement[] };
    size(): number;
  };
}

/** A button node for computeAriaRef(). */
function buttonNode(element: FakeElement, name: string, role = "button") {
  return { role, name, element, box: { visible: true }, receivesPointerEvents: true, ref: "" };
}

describe("the stable-refs patch", () => {
  const bundle = readFileSync(driverPath, "utf8");

  it("leaves an injected script that still parses, with the lookup in the aria-ref engine", () => {
    const out = applyDriverPatches(bundle, [STABLE_REFS]);
    expect(out.outcomes).toEqual([{ id: "stable-refs", applied: true }]);
    const patched = injectedScript(out.source);
    expect(() => new Function(patched)).not.toThrow();
    expect(patched).toContain("return turnoRefLookup(selector, this.document);");
    expect(patched).toContain("turnoRememberRef(ariaRef.ref, element);");
    expect(patched).toContain("turnoLastRef: lastRef,");
    // The server side: each snapshot starts its frame's counter where the last one ended.
    // The server side: each snapshot starts its frame's counter where the last one ended, in one
    // turn per frame.
    expect(out.source).toContain("turnoRefBase: frame._turnoRefNext || 0");
    expect(out.source).toContain("frame._turnoRefNext = Math.max(");
    expect(out.source).toContain("frame._turnoRefTurn = new Promise(");
  });

  it("applies together with every other patch", () => {
    const out = applyDriverPatches(bundle, DRIVER_PATCHES);
    expect(out.outcomes.every((o) => o.applied)).toBe(true);
    expect(() => new Function(injectedScript(out.source))).not.toThrow();
  });

  it("keeps a ref when only the name changes, and gives a new one for a new role", () => {
    const { computeAriaRef } = patchedRefs();
    const doc = {};
    const element: FakeElement = { isConnected: true, ownerDocument: doc };
    const node = (role: string, name: string) => ({
      role,
      name,
      element,
      box: { visible: true },
      receivesPointerEvents: true,
      ref: undefined as string | undefined,
    });
    const options = { refs: "interactable", refPrefix: "" };
    const first = node("button", "Cart (0)");
    computeAriaRef(first, options);
    const renamed = node("button", "Cart (1)");
    computeAriaRef(renamed, options);
    expect(renamed.ref).toBe(first.ref);
    expect(element._ariaRef?.name).toBe("Cart (1)");
    const back = node("button", "Cart (0)");
    computeAriaRef(back, options);
    expect(back.ref).toBe(first.ref);
    const link = node("link", "Cart (0)");
    computeAriaRef(link, options);
    expect(link.ref).not.toBe(first.ref);
  });

  it("finds an element by an earlier ref while it is in its document and holds that ref", () => {
    const { computeAriaRef, turnoRefLookup } = patchedRefs();
    const doc = {};
    const options = { refs: "interactable", refPrefix: "f2" };
    const make = (role: string, name: string): { element: FakeElement; ref: string } => {
      const element: FakeElement = { isConnected: true, ownerDocument: doc };
      const node = { role, name, element, box: { visible: true }, receivesPointerEvents: true, ref: "" };
      computeAriaRef(node, options);
      return { element, ref: node.ref };
    };
    const kept = make("button", "Alpha");
    const removed = make("button", "Beta");
    const moved = make("button", "Gamma");
    expect(kept.ref).toMatch(/^f2e\d+$/);
    expect(turnoRefLookup(kept.ref, doc)).toEqual([kept.element]);
    removed.element.isConnected = false;
    expect(turnoRefLookup(removed.ref, doc)).toEqual([]);
    moved.element.ownerDocument = {};
    expect(turnoRefLookup(moved.ref, doc)).toEqual([]);
    expect(turnoRefLookup("f2e999", doc)).toEqual([]);
    // A new role gives the element a new ref: its old one no longer finds it.
    const node = {
      role: "link",
      name: "Alpha",
      element: kept.element,
      box: { visible: true },
      receivesPointerEvents: true,
      ref: "",
    };
    computeAriaRef(node, options);
    expect(node.ref).not.toBe(kept.ref);
    expect(turnoRefLookup(kept.ref, doc)).toEqual([]);
    expect(turnoRefLookup(node.ref, doc)).toEqual([kept.element]);
  });

  it("finds nothing by a ref whose element moved into another document, on either path", () => {
    const { computeAriaRef, engineFor } = patchedRefs();
    const doc = {};
    const element: FakeElement = { isConnected: true, ownerDocument: doc };
    const node = buttonNode(element, "Move me");
    computeAriaRef(node, { refs: "interactable", refPrefix: "" });
    const last = { info: new Map([[node.ref, { element }]]) };
    expect(engineFor(doc, last).queryAll({}, node.ref)).toEqual([element]);
    expect(engineFor(doc, undefined).queryAll({}, node.ref)).toEqual([element]);
    // adoptNode() into a frame's document: still connected, in another document.
    element.ownerDocument = {};
    expect(engineFor(doc, last).queryAll({}, node.ref)).toEqual([]);
    expect(engineFor(doc, undefined).queryAll({}, node.ref)).toEqual([]);
    element.ownerDocument = doc;
    element.isConnected = false;
    expect(engineFor(doc, last).queryAll({}, node.ref)).toEqual([]);
  });

  it("never gives a ref twice, and each snapshot drops the entries of elements that are gone", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const { computeAriaRef, turnoSweepRefs, size } = patchedRefs();
    const doc = {};
    const options = { refs: "interactable", refPrefix: "" };
    const seen = new Set<string>();
    const kept: FakeElement[] = [];
    const remember = (n: number, keep: boolean) => {
      for (let i = 0; i < n; i++) {
        const element: FakeElement = { isConnected: true, ownerDocument: doc };
        if (keep) kept.push(element);
        const node = buttonNode(element, `b${seen.size}`);
        computeAriaRef(node, options);
        expect(seen.has(node.ref)).toBe(false);
        seen.add(node.ref);
      }
    };
    remember(20, true);
    remember(20_000, false);
    expect(size()).toBe(20_020);
    // WeakRef targets stay alive until the current job ends.
    await new Promise((r) => setImmediate(r));
    gc();
    await new Promise((r) => setImmediate(r));
    gc();
    // Each snapshot checks a slice of the table: a few of them cover it all.
    for (let i = 0; i < 100; i++) turnoSweepRefs(256);
    expect(size()).toBeLessThan(100);
    expect(size()).toBeGreaterThanOrEqual(20);
    // A role change leaves the old ref to nobody: the next sweep drops it.
    computeAriaRef(buttonNode(kept[0]!, "b0", "link"), options);
    const before = size();
    turnoSweepRefs(1_000);
    expect(size()).toBe(before - 1);
  });

  it("checks a slice of a large table per snapshot, not the whole table", () => {
    const { computeAriaRef, turnoSweepRefs, size } = patchedRefs();
    const doc = {};
    const options = { refs: "interactable", refPrefix: "" };
    const live: FakeElement[] = [];
    for (let i = 0; i < 65_536; i++) {
      const element: FakeElement = { isConnected: true, ownerDocument: doc };
      live.push(element);
      computeAriaRef(buttonNode(element, `b${i}`), options);
    }
    const time = (budget: number) => {
      const start = performance.now();
      for (let i = 0; i < 20; i++) turnoSweepRefs(budget);
      return (performance.now() - start) / 20;
    };
    const slice = time(256 + 20);
    const whole = time(65_536);
    // A partial snapshot of 20 elements no longer pays for the 65,536 live entries.
    expect(slice).toBeLessThan(whole);
    expect(size()).toBe(65_536);
    console.info(
      `sweep of 65,536 live entries: ${whole.toFixed(2)} ms whole, ${slice.toFixed(3)} ms per snapshot of 20`,
    );
  });

  it("never gives a ref twice in a frame when a snapshot waits while the frame navigates", async () => {
    const source = applyDriverPatches(readFileSync(driverPath, "utf8"), [STABLE_REFS]).source;
    const harness = serverHarness(source);
    const { frame, snap, navigate, refOf } = harness;
    const a = navigate(["Alpha"]);
    expect(await snap()).toEqual(["f1e1"]);

    // A snapshot of the frame waits before its frame resolves.
    const open = harness.hold();
    const waiting = snap();
    // Meanwhile another one reads the frame: a new element in A gets the next ref.
    a.add("Beta");
    expect(await snap()).toEqual(["f1e1", "f1e2"]);
    const old = refOf(a, "Beta") ?? "";
    expect(old).toBe("f1e2");

    // The frame navigates to B, and the first snapshot goes on in B.
    const b = navigate(["One", "Two"]);
    open();
    const inB = await waiting;
    expect(inB).toEqual(["f1e3", "f1e4"]);
    expect(frame._turnoRefNext).toBe(4);
    expect(harness.query(old)).toEqual([]);

    // A snapshot of part of B, then the old refs: they find nothing in B.
    expect(await snap(["Two"])).toEqual(["f1e4"]);
    expect(harness.query(old)).toEqual([]);
    expect(harness.query("f1e1")).toEqual([]);
    expect(harness.query("f1e3")).toEqual([b.elements[0]]);
  });

  it("lets snapshots of one frame wait for each other while one is being evaluated", async () => {
    const source = applyDriverPatches(readFileSync(driverPath, "utf8"), [STABLE_REFS]).source;
    const harness = serverHarness(source);
    const { snap, navigate } = harness;
    navigate(["Alpha", "Beta"]);
    // The evaluation in A is slow; the frame navigates and a snapshot of B starts meanwhile.
    const slow = harness.slowEvaluation();
    const inA = snap();
    await new Promise((r) => setImmediate(r));
    navigate(["One", "Two"]);
    const inB = snap();
    await new Promise((r) => setImmediate(r));
    slow.finish();
    expect(await inA).toEqual(["f1e1", "f1e2"]);
    expect(await inB).toEqual(["f1e3", "f1e4"]);
  });

  it("frees the frame's turn when an evaluation fails", async () => {
    const source = applyDriverPatches(readFileSync(driverPath, "utf8"), [STABLE_REFS]).source;
    const harness = serverHarness(source);
    harness.navigate(["Alpha"]);
    harness.failNext();
    await expect(harness.snap()).rejects.toThrow("Execution context was destroyed");
    expect(await harness.snap()).toEqual(["f1e1"]);
  });
});

interface Doc {
  elements: FakeElement[];
  add(name: string): FakeElement;
}

/**
 * The driver's own server code for a snapshot of a frame (the selector call and the per-frame
 * snapshot function, as patched), on one frame whose documents are worlds of the patched
 * injected script, with the DOM, the tree walk and the frame resolution replaced by doubles.
 */
function serverHarness(source: string) {
  const script = injectedScript(source);
  const counter = script.slice(script.indexOf("var lastRef = 0;"), script.indexOf("function toInternalOptions("));
  const compute = topLevel(script, "function computeAriaRef(ariaNode, options) {");
  const method = (head: string, next: string) => {
    const start = script.indexOf(head);
    return script.slice(start, script.indexOf(next, start)).trim();
  };
  const snapshotMethod = method("  ariaSnapshotJSON(node, options) {", "\n  ariaSnapshotForRecorder() {");
  const engine = method("  _createAriaRefEngine() {", "\n  _createAriaTemplateEngine() {");
  // One world per document: its own counter and table, as each injected script has.
  const makeWorld = new Function(
    "doc",
    `const Node = { ELEMENT_NODE: 1 };
const ariaNodeElement = (node) => node.element;
${counter}
${compute}
function generateAriaTree(root, options) {
  const info = new Map();
  for (const element of root.only || doc.elements) {
    const node = { role: "button", name: element.name, element, box: { visible: true }, receivesPointerEvents: true };
    computeAriaRef(node, { ...options, refs: "interactable" });
    info.set(node.ref, node);
  }
  return { info, iframeRefs: [], refs: [...info.keys()] };
}
const renderAriaTreeAsJSON = (tree) => ({ json: tree.refs, iframeDepths: {} });
return {
  _frameSeq: 1,
  document: doc,
  querySelectorAll: () => [{ nodeType: 1, ownerDocument: { baseURI: "" }, only: doc.only }],
  checkDeprecatedSelectorUsage() {},
  eval: (text) => (0, eval)(text),
  ${snapshotMethod},
  ${engine},
};`,
  ) as (doc: Doc & { only?: FakeElement[] }) => Record<string, unknown> & {
    _createAriaRefEngine(): { queryAll(root: object, selector: string): FakeElement[] };
  };

  const bundleMethod = source.slice(
    source.indexOf("      async _callOnSelectorInternal("),
    source.indexOf("      async callOnSelector("),
  );
  const bundleSnapshot = source.slice(
    source.indexOf("async function ariaSnapshotWithBaseURIForFrame("),
    source.indexOf("function ensureArrayLimit("),
  );
  class NonRecoverableDOMError extends Error {}
  class EvaluationStalledError extends Error {}
  const { callOnSelectorInternal, ariaSnapshotWithBaseURIForFrame } = new Function(
    "NonRecoverableDOMError",
    "EvaluationStalledError",
    "nullProgress",
    "stringifySelector2",
    `${bundleMethod.trim().replace("async _callOnSelectorInternal(", "async function callOnSelectorInternal(")}
${bundleSnapshot}
return { callOnSelectorInternal, ariaSnapshotWithBaseURIForFrame };`,
  )(NonRecoverableDOMError, EvaluationStalledError, {}, String) as {
    callOnSelectorInternal: (...args: unknown[]) => Promise<unknown>;
    ariaSnapshotWithBaseURIForFrame: (...args: unknown[]) => Promise<{ json: string[] }>;
  };

  let doc: Doc & { only?: FakeElement[] } = { elements: [], add: () => ({}) as FakeElement };
  let world = makeWorld(doc);
  const gates: Promise<void>[] = [];
  let slow: Promise<void> | undefined;
  let fail = false;
  const selectors = {
    async resolveFramesForSelector() {
      const gate = gates.shift();
      if (gate) await gate;
      return [{ frame, info: { world: "utility", parsed: {}, strict: false }, scope: {}, frameVisible: true }];
    },
    callOnSelector(target: unknown, fn: unknown, arg: unknown) {
      return callOnSelectorInternal.call(selectors, target, fn, arg, true);
    },
    _describeClosedShadowRoots: async () => undefined,
  };
  const frame: Record<string, unknown> = {
    seq: 1,
    selectors,
    async context() {
      const current = world;
      return {
        injectedScript: async () => ({
          async evaluate(fn: (w: unknown, p: unknown) => unknown, params: unknown) {
            if (slow) await slow;
            if (fail) {
              fail = false;
              throw new Error("Execution context was destroyed");
            }
            return fn(current, params);
          },
        }),
      };
    },
    retryWithProgressAndTimeouts: (progress: unknown, _t: unknown, fn: (p: unknown, c: unknown) => unknown) =>
      fn(progress, Symbol("continue")),
    isNonRetriableError: () => true,
    raceAgainstEvaluationStallingEvents: (fn: () => unknown) => fn(),
  };
  const progress = { race: (x: unknown) => x, setAllowConcurrentOrNestedRaces() {} };

  return {
    frame,
    /** A snapshot of the frame's document, or of the given elements of it (a part). */
    async snap(names?: string[]) {
      const current = doc;
      current.only = names
        ? current.elements.filter((e) => names.includes((e as { name?: string }).name ?? ""))
        : undefined;
      const out = await ariaSnapshotWithBaseURIForFrame(progress, frame, undefined, { mode: "ai" });
      current.only = undefined;
      return out.json;
    },
    /** The frame loads a new document with buttons of these names. */
    navigate(names: string[]) {
      const next: Doc = {
        elements: [],
        add(name: string) {
          const element = { isConnected: true, ownerDocument: next, name } as FakeElement;
          next.elements.push(element);
          return element;
        },
      };
      for (const name of names) next.add(name);
      for (const element of doc.elements) element.isConnected = false;
      doc = next;
      world = makeWorld(next);
      return next;
    },
    refOf: (d: Doc, name: string) =>
      (d.elements.find((e) => (e as { name?: string }).name === name) as FakeElement)._ariaRef?.ref,
    query: (ref: string) => world._createAriaRefEngine().queryAll({}, ref),
    /** The next snapshot waits before its frame resolves, until the returned function runs. */
    hold() {
      let open!: () => void;
      gates.push(new Promise<void>((r) => (open = r)));
      return () => open();
    },
    slowEvaluation() {
      let finish!: () => void;
      slow = new Promise<void>((r) => (finish = r));
      return {
        finish() {
          slow = undefined;
          finish();
        },
      };
    },
    failNext() {
      fail = true;
    },
  };
}
