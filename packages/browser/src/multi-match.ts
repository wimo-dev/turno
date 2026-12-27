/**
 * Which of many strings occur in a text, in one walk of the text (Aho-Corasick over UTF-16 code
 * units, so a match is exactly what `text.includes(needle)` finds). The redactor uses it to skip
 * the masked values a text does not hold, instead of searching the whole text once per value.
 * Needles are non-empty: an empty one is never reported (the redactor's are 4 units or more).
 */
export class MultiMatch {
  /** The root's edges by code unit (0: back to the root), the one node most steps start from. */
  private readonly rootNext: Int32Array;
  /**
   * Every other edge in one open-addressing table (`slot`): its node (-1: empty), code unit and
   * target. A node near the root has up to one edge per letter or digit, too many for a list.
   */
  private readonly slotNode: Int32Array;
  private readonly slotCode: Uint16Array;
  private readonly slotTarget: Int32Array;
  private readonly slotMask: number;
  private readonly fail: Int32Array;
  /** The nearest node on the failure chain (itself included) where a needle ends; -1: none. */
  private readonly outLink: Int32Array;
  /** The needle that ends at each node (an index into `needles`), -1 for none: one at most. */
  private readonly endOf: Int32Array;

  constructor(readonly needles: readonly string[]) {
    const first: number[] = [-1];
    const code: number[] = [];
    const target: number[] = [];
    const next: number[] = [];
    const ends: number[] = [-1];
    const child = (node: number, c: number) => {
      for (let e = first[node] ?? -1; e !== -1; e = next[e] ?? -1) if (code[e] === c) return target[e] ?? -1;
      return -1;
    };
    needles.forEach((needle, i) => {
      if (!needle) return;
      let node = 0;
      for (let k = 0; k < needle.length; k++) {
        const c = needle.charCodeAt(k);
        let to = child(node, c);
        if (to === -1) {
          to = first.length;
          first.push(-1);
          ends.push(-1);
          code.push(c);
          target.push(to);
          next.push(first[node] ?? -1);
          first[node] = code.length - 1;
        }
        node = to;
      }
      // The same needle twice ends at the same node: the first stays.
      if (ends[node] === -1) ends[node] = i;
    });
    const nodes = first.length;
    // While building, each node's edges form a list: its first edge (-1: none), then `edgeNext`.
    const firstEdge = Int32Array.from(first);
    const edgeCode = Uint16Array.from(code);
    const edgeTarget = Int32Array.from(target);
    const edgeNext = Int32Array.from(next);
    this.endOf = Int32Array.from(ends);
    this.rootNext = new Int32Array(65536);
    for (let e = firstEdge[0] ?? -1; e !== -1; e = edgeNext[e] ?? -1)
      this.rootNext[edgeCode[e] ?? 0] = edgeTarget[e] ?? 0;
    let size = 16;
    while (size < code.length * 2) size *= 2;
    this.slotMask = size - 1;
    this.slotNode = new Int32Array(size).fill(-1);
    this.slotCode = new Uint16Array(size);
    this.slotTarget = new Int32Array(size);
    for (let node = 1; node < nodes; node++)
      for (let e = firstEdge[node] ?? -1; e !== -1; e = edgeNext[e] ?? -1) {
        const c = edgeCode[e] ?? 0;
        let at = MultiMatch.slotOf(node, c) & this.slotMask;
        while ((this.slotNode[at] ?? -1) !== -1) at = (at + 1) & this.slotMask;
        this.slotNode[at] = node;
        this.slotCode[at] = c;
        this.slotTarget[at] = edgeTarget[e] ?? 0;
      }
    this.fail = new Int32Array(nodes);
    this.outLink = new Int32Array(nodes).fill(-1);
    // Breadth first, so a node's failure target is final before its children need it.
    const queue: number[] = [];
    for (let e = firstEdge[0] ?? -1; e !== -1; e = edgeNext[e] ?? -1) queue.push(edgeTarget[e] ?? 0);
    for (let q = 0; q < queue.length; q++) {
      const node = queue[q] ?? 0;
      const failed = this.fail[node] ?? 0;
      this.outLink[node] = (ends[node] ?? -1) !== -1 ? node : (this.outLink[failed] ?? -1);
      for (let e = firstEdge[node] ?? -1; e !== -1; e = edgeNext[e] ?? -1) {
        const to = edgeTarget[e] ?? 0;
        this.fail[to] = node === 0 ? 0 : this.step(failed, edgeCode[e] ?? 0);
        queue.push(to);
      }
    }
  }

  /** Where the edge of `node` for code unit `c` starts its search in the table. */
  private static slotOf(node: number, c: number): number {
    return Math.imul(node, 0x9e3779b1) ^ Math.imul(c + 1, 0x85ebca6b);
  }

  /** The child of `node` (not the root) for code unit `c`, or -1. */
  private child(node: number, c: number): number {
    const mask = this.slotMask;
    for (let at = MultiMatch.slotOf(node, c) & mask; ; at = (at + 1) & mask) {
      const held = this.slotNode[at] ?? -1;
      if (held === -1) return -1;
      if (held === node && this.slotCode[at] === c) return this.slotTarget[at] ?? 0;
    }
  }

  /** The node after `node` reads code unit `c`. */
  private step(node: number, c: number): number {
    let at = node;
    while (at !== 0) {
      const to = this.child(at, c);
      if (to !== -1) return to;
      at = this.fail[at] ?? 0;
    }
    return this.rootNext[c] ?? 0;
  }

  /** The needles that occur in `text`, as a set of the needles themselves. */
  find(text: string): Set<string> {
    const found = new Set<string>();
    const seen = new Uint8Array(this.fail.length);
    let node = 0;
    for (let k = 0; k < text.length; k++) {
      node = this.step(node, text.charCodeAt(k));
      // Every needle on this node's output chain occurs; a node already read has its chain read.
      for (
        let out = this.outLink[node] ?? -1;
        out !== -1 && !seen[out];
        out = this.outLink[this.fail[out] ?? 0] ?? -1
      ) {
        seen[out] = 1;
        found.add(this.needles[this.endOf[out] ?? 0] ?? "");
      }
    }
    return found;
  }
}
