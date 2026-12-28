import { type DriverPatch, marker } from "./format.js";

/**
 * Refs that hold while an element stays in its document, for the snapshots the driver's injected
 * script writes (`ariaSnapshot({ mode: "ai" })`, which turno-browser's page snapshots are) and
 * the `aria-ref=` selectors that act on them.
 *
 * The driver already numbers refs per document and keeps a ref on its element, but it gives the
 * element a new ref whenever its accessible name changes (a counter, a button that now says
 * something else), and it finds a ref only among the elements of the last snapshot: after a
 * snapshot of part of the page, or of a page where an element was briefly covered, a ref the
 * model read earlier no longer works although its element is still there. With this patch:
 *
 * - an element keeps its ref when only its name changes; a new role still gives it a new ref,
 *   since a different role is a different control to act on;
 * - an `aria-ref=` selector that the last snapshot does not know looks up the element that ref
 *   was given to in this document;
 * - either way, a ref finds its element only while the element is in the document that gave the
 *   ref and still holds that ref (an element moved into another document finds nothing);
 * - a frame's refs continue from one document to the next (a reload, a navigation of the page or
 *   of a frame): the driver numbers each document from e1, so after a navigation an earlier
 *   document's ref could name an element of the new one. The server keeps, per frame, the
 *   highest ref number a snapshot of that frame gave out, and each snapshot starts its document's
 *   counter there, so a ref is never given twice in a frame and a ref from an earlier document
 *   finds nothing. That holds within a tab while the server runs: frame numbers are per tab (the
 *   main frame of every tab numbers `eN`), and a server started again, also one that attaches to
 *   a browser still running, numbers from e1 again, as the driver does.
 *
 * The frame's number is read, the snapshot taken and the number raised in one turn per frame:
 * snapshots of one frame that overlap (two calls, or a page and its frame while the frame
 * navigates) wait for each other there, once the frame and its document are resolved, so none
 * starts from a number another one has already used. The turn ends when the evaluation ends,
 * also when the caller stopped waiting for it, and before the snapshots of child frames start.
 * A ref with a generation of its document would need a third part in `f<frame>e<n>`, which the
 * driver's ref parser does not accept.
 *
 * The driver's counter on the element is the key: the CDP `backendNodeId` names the same node for
 * the same lifetime, but reading it would take one round trip per element for every snapshot.
 * The lookup table holds weak references, so it keeps no removed element alive. Each snapshot
 * checks a slice of the table for entries whose element is gone or holds another ref (as many
 * entries as the snapshot remembered, plus 256), going on from where the last one stopped, so a
 * snapshot costs in proportion to its own size and the whole table is checked every few
 * snapshots; a lookup checks its entry anyway.
 */

const ID = "stable-refs";

/** Code as it stands inside the single-quoted string that holds the injected script. */
function inInjectedSource(code: string): string {
  return code.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n");
}

/**
 * Added next to the driver's ref counter: the table of the refs this document gave out, kept
 * by remember(), and the lookup the `aria-ref` engine falls back to.
 */
const HELPERS = `var turnoRefs = new Map();
var turnoRefsSeen = 0;
var turnoSweepAt = null;
function turnoRememberRef(ref, element) {
  if (typeof WeakRef !== "function")
    return;
  turnoRefsSeen++;
  const held = turnoRefs.get(ref);
  if (held && held.deref() === element)
    return;
  turnoRefs.set(ref, new WeakRef(element));
}
function turnoSweepRefs(budget) {
  for (let left = budget; left > 0; left--) {
    if (!turnoSweepAt) {
      if (!turnoRefs.size)
        return;
      turnoSweepAt = turnoRefs.entries();
    }
    const next = turnoSweepAt.next();
    if (next.done) {
      turnoSweepAt = null;
      continue;
    }
    const [key, value] = next.value;
    const kept = value.deref();
    if (!kept || !kept._ariaRef || kept._ariaRef.ref !== key)
      turnoRefs.delete(key);
  }
}
function turnoRefHolds(element, ref, document) {
  return !!element && element.isConnected && element.ownerDocument === document && !!element._ariaRef && element._ariaRef.ref === ref;
}
function turnoRefLookup(ref, document) {
  const held = turnoRefs.get(ref);
  const element = held && held.deref();
  return turnoRefHolds(element, ref, document) ? [element] : [];
}
`;

const COUNTER = "var lastRef = 0;\nfunction toInternalOptions(options) {";

const KEEP_REF = `  let ariaRef = element._ariaRef;
  if (!ariaRef || ariaRef.role !== ariaNode.role || ariaRef.name !== ariaNode.name) {
    ariaRef = { role: ariaNode.role, name: ariaNode.name, ref: ((_a = options.refPrefix) != null ? _a : "") + "e" + ++lastRef };
    element._ariaRef = ariaRef;
  }
  ariaNode.ref = ariaRef.ref;`;

const REF_ENGINE = `      const result = (_b = (_a = this._lastAriaSnapshotForQuery) == null ? void 0 : _a.info) == null ? void 0 : _b.get(selector);
      return result && result.element.isConnected ? [result.element] : [];`;

const SNAPSHOT = `    options = { ...options, refPrefix: this._frameSeq && options.mode === "ai" ? "f" + this._frameSeq : "" };
    const ariaSnapshot = generateAriaTree(node, options);
    const rendered = renderAriaTreeAsJSON(ariaSnapshot, options);
    this._lastAriaSnapshotForQuery = ariaSnapshot;
    return {
      json: rendered.json,`;

/** The server side, outside the injected script: the options each frame's snapshot is asked with. */
const SNAPSHOT_OPTIONS = `              mode: options.mode ?? "default",
              doNotRenderActive: options.doNotRenderActive,`;

/** The server side: where a selector call evaluates in the frame it resolved. */
const RESULT_START = `          const getResult = async () => {
            const describedScope = !scope ? await frame.selectors._describeClosedShadowRoots() : void 0;`;

const EVALUATE = `              const injected = await context.injectedScript();
              const method2 = returnByValue ? "evaluate" : "evaluateHandle";`;

const EVALUATE_ARG = `                  arg: arg2,
                  callWithoutMatches: target.callWithoutMatches,`;

const EVALUATED = `              if (returnByValue && evalResult2 === "--playwright--no--result--value--") return;`;

const RESULT_END = `            } finally {
              for (const element3 of elements || []) element3.dispose();
            }`;

export const STABLE_REFS: DriverPatch = {
  id: ID,
  setting: "--stable-refs",
  reason:
    "Snapshot refs change when an element's name changes, only the last snapshot's refs resolve, and a frame's next document numbers refs from e1 again; this keeps each element's ref while it stays in its document, lets an earlier ref find it, and never gives a ref twice in a frame.",
  edits: [
    {
      anchor: inInjectedSource(COUNTER),
      replacement: inInjectedSource(
        COUNTER.replace("var lastRef = 0;\n", `var lastRef = 0;\n${marker(ID)}\n${HELPERS}`),
      ),
    },
    {
      anchor: inInjectedSource(KEEP_REF),
      replacement: inInjectedSource(
        KEEP_REF.replace(
          "  let ariaRef = element._ariaRef;\n",
          `  let ariaRef = element._ariaRef;
  ${marker(ID)}
  if (ariaRef && ariaRef.role === ariaNode.role && ariaRef.name !== ariaNode.name) {
    ariaRef = { role: ariaRef.role, name: ariaNode.name, ref: ariaRef.ref };
    element._ariaRef = ariaRef;
  }
`,
        ).replace(
          "  ariaNode.ref = ariaRef.ref;",
          "  turnoRememberRef(ariaRef.ref, element);\n  ariaNode.ref = ariaRef.ref;",
        ),
      ),
    },
    {
      anchor: inInjectedSource(REF_ENGINE),
      replacement: inInjectedSource(
        REF_ENGINE.replace(
          "      return result && result.element.isConnected ? [result.element] : [];",
          `      ${marker(ID)}
      if (result)
        return turnoRefHolds(result.element, selector, this.document) ? [result.element] : [];
      return turnoRefLookup(selector, this.document);`,
        ),
      ),
    },
    {
      anchor: inInjectedSource(SNAPSHOT),
      replacement: inInjectedSource(
        SNAPSHOT.replace(
          "    const ariaSnapshot = generateAriaTree(node, options);\n",
          `    ${marker(ID)}
    if (typeof options.turnoRefBase === "number" && options.turnoRefBase > lastRef)
      lastRef = options.turnoRefBase;
    turnoRefsSeen = 0;
    const ariaSnapshot = generateAriaTree(node, options);
    turnoSweepRefs(turnoRefsSeen + 256);
`,
        ).replace("      json: rendered.json,", "      turnoLastRef: lastRef,\n      json: rendered.json,"),
      ),
    },
    {
      anchor: SNAPSHOT_OPTIONS,
      replacement: `${SNAPSHOT_OPTIONS}
              ${marker(ID)}
              turnoRefBase: true,`,
    },
    {
      anchor: RESULT_START,
      replacement: RESULT_START.replace(
        "async () => {\n",
        `async () => {
            ${marker(ID)}
            let turnoRelease;
`,
      ),
    },
    {
      anchor: EVALUATE,
      replacement: EVALUATE.replace(
        "await context.injectedScript();\n",
        `await context.injectedScript();
              ${marker(ID)}
              if (arg2 && arg2.turnoRefBase === true) {
                const turnoBefore = frame._turnoRefTurn || Promise.resolve();
                let turnoDone;
                frame._turnoRefTurn = new Promise((resolve) => {
                  turnoDone = resolve;
                });
                await turnoBefore;
                turnoRelease = turnoDone;
              }
`,
      ),
    },
    {
      anchor: EVALUATE_ARG,
      replacement: EVALUATE_ARG.replace(
        "arg: arg2,",
        `${marker(ID)}
                  arg: turnoRelease ? { ...arg2, turnoRefBase: frame._turnoRefNext || 0 } : arg2,`,
      ),
    },
    {
      anchor: EVALUATED,
      replacement: `              ${marker(ID)}
              if (turnoRelease && evalResult2 && typeof evalResult2.turnoLastRef === "number")
                frame._turnoRefNext = Math.max(frame._turnoRefNext || 0, evalResult2.turnoLastRef);
${EVALUATED}`,
    },
    {
      anchor: RESULT_END,
      replacement: RESULT_END.replace(
        "            } finally {\n",
        `            } finally {
              ${marker(ID)}
              if (turnoRelease)
                turnoRelease();
`,
      ),
    },
  ],
};
