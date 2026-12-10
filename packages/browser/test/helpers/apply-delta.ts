import { type SnapNode, lineOf, parseSnapshot, refOf, renderSnapshot } from "../../src/snapshot-compact.js";

/**
 * What a model does with a delta (`snapshotDelta`): the page it had, with each changed or added
 * element put in place, each `- unchanged [children=4-9]` line replaced by those children of the
 * element as it had them, each ref shown without what is inside it given its old content, and
 * the removed refs taken out. The tests check that this gives the new page exactly.
 */
export function applyDelta(base: string, delta: string): string {
  let roots = parseSnapshot(base);
  const byRef = new Map<string, { node: SnapNode; parent: SnapNode | undefined }>();
  const refIn = (n: SnapNode) => (n.parsed ? refOf(n) : undefined);
  const index = (nodes: SnapNode[], parent: SnapNode | undefined) => {
    for (const n of nodes) {
      const r = refIn(n);
      if (r) byRef.set(r, { node: n, parent });
      index(n.children, n);
    }
  };
  index(roots, undefined);
  const siblings = (parent: SnapNode | undefined) => (parent ? parent.children : roots);
  const range = (n: SnapNode) => {
    if (!n.parsed || n.role !== "unchanged") return undefined;
    const m = n.attrs.map((a) => /^\[children=(\d+)(?:-(\d+))?\]$/.exec(a)).find(Boolean);
    return m ? [Number(m[1]), Number(m[2] ?? m[1])] : undefined;
  };
  const hasRange = (n: SnapNode): boolean => n.children.some((c) => range(c) || (!refIn(c) && hasRange(c)));
  // The pairing the delta's writer uses: role and name, whatever the states.
  const keyOf = (n: SnapNode) => (n.parsed ? `${n.role} ${n.name ?? ""}` : n.raw);
  /** `nodes` (children as the delta writes them) rebuilt against `old`, the children the reader had. */
  const rebuild = (nodes: readonly SnapNode[], old: readonly SnapNode[]): SnapNode[] => {
    let cursor = 0;
    return nodes.flatMap((n) => {
      const r = range(n);
      if (r) {
        cursor = r[1]!;
        return old.slice(r[0]! - 1, r[1]);
      }
      const ref = refIn(n);
      const held = ref ? byRef.get(ref) : undefined;
      if (held) {
        const children = n.children.length ? rebuild(n.children, held.node.children) : held.node.children;
        return [{ ...n, children }];
      }
      if (!ref && hasRange(n)) {
        const k = old.findIndex((o, i) => i >= cursor && !refIn(o) && keyOf(o) === keyOf(n));
        cursor = k + 1;
        return [{ ...n, children: rebuild(n.children, old[k]!.children) }];
      }
      return [{ ...n, children: rebuild(n.children, []) }];
    });
  };
  for (const section of delta.split(/^# /m).filter(Boolean)) {
    const [head = "", ...rest] = section.split("\n");
    const body = rest.join("\n");
    if (head.startsWith("The whole page")) return body;
    const nodes = parseSnapshot(body);
    if (head.startsWith("Removed")) {
      for (const n of nodes) {
        // Gone with its parent's new content already, or still there to take out.
        const e = byRef.get(refIn(n)!);
        const list = e ? siblings(e.parent) : [];
        if (e && list.includes(e.node)) list.splice(list.indexOf(e.node), 1);
      }
      continue;
    }
    if (head.startsWith("The page's top level")) {
      roots = rebuild(nodes, roots);
      index(roots, undefined);
      continue;
    }
    for (const n of nodes) {
      const ref = refIn(n);
      const e = ref ? byRef.get(ref) : undefined;
      if (!e) throw new Error(`a changed element the page did not have: ${lineOf(n)}`);
      const [next] = rebuild([n], siblings(e.parent));
      const list = siblings(e.parent);
      list[list.indexOf(e.node)] = next!;
      index([next!], e.parent);
    }
  }
  return renderSnapshot(roots);
}
