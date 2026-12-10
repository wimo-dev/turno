import {
  type SnapNode,
  YAML_BLOCK,
  compactSnapshot,
  lineOf,
  parseSnapshot,
  refOf,
  renderSnapshot,
} from "./snapshot-compact.js";

/**
 * What changed on a page between two compact snapshots, by ref. After an action that stays on
 * the page, the model already holds the snapshot it acted on; sending the elements that changed
 * costs a fraction of the whole page. Playwright had an incremental snapshot mode (the changed
 * element marked `<changed>`, each unchanged subtree inside it with a ref as one
 * `- ref=eN [unchanged]` line) and removed it in microsoft/playwright#39777; a maintainer later
 * called it "inefficient ... a lot of complexity for little benefit" (microsoft/playwright-mcp#1654).
 * Since then Playwright answers an action with a link to the snapshot file only: the model that
 * wants to see the result calls browser_snapshot. Here the changes ride on the action's result,
 * and only when it is safe and smaller (`SnapshotDeltas`): an action that stays on the page
 * (same session, same URL), a base the model was given whole, and changes at most half the
 * compact page. Otherwise the result stays as upstream writes it. browser_snapshot always
 * returns the whole page. Applying the changes to the base gives the compact snapshot exactly
 * (the tests check it).
 *
 * Each element with a ref has its own line (role, name, states, value) and its content: what is
 * inside it down to the next elements with refs, which stand in as their refs. Text without a
 * ref of its own belongs to the nearest element with one (or to the page's top level).
 *
 * - An element whose own line changed (a value typed, a box checked, the focus) is that line
 *   alone: a ref shown without what is inside it keeps its content.
 * - An element whose content changed is its line and its children, where a child element with a
 *   ref is its line alone, a new one comes whole, and a stretch of children that did not change
 *   is one line, `- unchanged [children=4-9]`: the 4th to 9th children the element had, as they
 *   were. A child without a ref that kept its role and name is written the same way, down to where its
 *   content changed. On a form that sits in one large container, a status line or an error
 *   message that changes is then a few lines, not the container's every field again.
 * - A ref that is gone is listed as removed.
 */

const ROOT = "(page)";

interface Entry {
  node: SnapNode | undefined;
  /** The element's line without what is inside it. */
  line: string;
  /** What is inside it down to the next refs, which show as `@ref`. */
  content: string;
}

const refIn = (node: SnapNode): string | undefined => (node.parsed ? refOf(node) : undefined);
const ownLine = (node: SnapNode): string => lineOf({ ...node, children: [] });

/** The line and the content of every element with a ref, and of the page around them. */
function entries(nodes: readonly SnapNode[]): Map<string, Entry> {
  const out = new Map<string, Entry>();
  const own = (children: readonly SnapNode[], depth: number, lines: string[]) => {
    for (const child of children) {
      const ref = refIn(child);
      if (ref) {
        lines.push(`${"  ".repeat(depth)}@${ref}`);
        visit(child, ref);
        continue;
      }
      lines.push(`${"  ".repeat(depth)}${lineOf(child)}`);
      own(child.children, depth + 1, lines);
    }
  };
  const visit = (node: SnapNode, ref: string) => {
    const lines: string[] = [];
    out.set(ref, { node, line: ownLine(node), content: "" });
    own(node.children, 0, lines);
    out.get(ref)!.content = lines.join("\n");
  };
  const rootLines: string[] = [];
  out.set(ROOT, { node: undefined, line: "", content: "" });
  own(nodes, 0, rootLines);
  out.get(ROOT)!.content = rootLines.join("\n");
  return out;
}

/**
 * A node with what is inside it: refs in `whole` with theirs, other refs as their line only
 * (noted in `shown`: their line is said here).
 */
function render(
  node: SnapNode,
  depth: number,
  out: string[],
  whole: (ref: string) => boolean,
  shown?: Set<string>,
): void {
  const ref = refIn(node);
  if (ref && !whole(ref)) {
    out.push(`${"  ".repeat(depth)}- ${ownLine(node)}`);
    shown?.add(ref);
    return;
  }
  out.push(`${"  ".repeat(depth)}- ${lineOf(node)}`);
  for (const child of node.children) render(child, depth + 1, out, whole, shown);
}

/** Past this many cells the middle of two child lists is not aligned: it is written out. */
const MAX_ALIGN_CELLS = 1_000_000;

/**
 * Pairs of indexes of a longest common subsequence of two key lists: the common start and end,
 * then the middle by dynamic programming when it is small enough.
 */
function common(a: readonly string[], b: readonly string[]): [number, number][] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const pairs: [number, number][] = [];
  for (let k = 0; k < start; k++) pairs.push([k, k]);
  const n = a.length - start - end;
  const m = b.length - start - end;
  if (n > 0 && m > 0 && n * m <= MAX_ALIGN_CELLS) {
    const len = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        len[i]![j] =
          a[start + i] === b[start + j] ? len[i + 1]![j + 1]! + 1 : Math.max(len[i + 1]![j]!, len[i]![j + 1]!);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) pairs.push([start + i++, start + j++]);
      else if (len[i + 1]![j]! >= len[i]![j + 1]!) i++;
      else j++;
    }
  }
  for (let k = end; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  return pairs;
}

/** A stretch of children as they were: `- unchanged [children=4-29]` (or `[children=4]`), from 1. */
const MARKER = /^ *- unchanged \[children=\d+(?:-\d+)?\]$/;

/** What pairs a node without a ref with its old self: its role and name, whatever its states. */
const pairKey = (n: SnapNode): string => (n.parsed ? `${n.role} ${n.name ?? ""}` : n.raw);

/**
 * The children of a node whose content changed, as the reader rebuilds them from the ones it
 * holds: a stretch that did not change as one `unchanged` line with its positions in the old
 * list, the rest written out. A child without a ref that kept its role and name but not its
 * content is its line, then its own children the same way; the reader pairs it with the first
 * old child of that role and name after the last one it placed (`cursor`), so it is written so
 * only when that pairing is the right one, and written out whole otherwise.
 */
function renderChildren(
  before: readonly SnapNode[],
  after: readonly SnapNode[],
  depth: number,
  out: string[],
  ctx: { whole: (ref: string) => boolean; shown: Set<string> },
): void {
  const key = (n: SnapNode) => {
    const ref = refIn(n);
    return ref ? `@${ref}` : pairKey(n);
  };
  const keys = before.map(key);
  const pairs = common(keys, after.map(key));
  const match = new Map(pairs.map(([i, j]) => [j, i]));
  const same = (i: number, j: number) => {
    const a = before[i]!;
    const b = after[j]!;
    return refIn(b) ? ownLine(a) === ownLine(b) : renderSnapshot([a]) === renderSnapshot([b]);
  };
  const indent = "  ".repeat(depth);
  let cursor = 0;
  let j = 0;
  while (j < after.length) {
    const i = match.get(j);
    const node = after[j]!;
    if (i !== undefined && same(i, j)) {
      // A stretch as it was: in the same order, with nothing between them.
      let end = j;
      while (end + 1 < after.length && match.get(end + 1) === i + end + 1 - j && same(i + end + 1 - j, end + 1)) end++;
      const marker = `${indent}- unchanged [children=${end === j ? i + 1 : `${i + 1}-${i + end - j + 1}`}]`;
      const written: string[] = [];
      const shown = new Set<string>();
      for (let k = j; k <= end; k++) render(after[k]!, depth, written, ctx.whole, shown);
      if (written.join("\n").length > marker.length) {
        out.push(marker);
        cursor = i + end - j + 1;
      } else {
        out.push(...written);
        for (const r of shown) ctx.shown.add(r);
      }
      j = end + 1;
      continue;
    }
    if (!refIn(node) && i !== undefined && keys.indexOf(keys[i]!, cursor) === i) {
      // The same node with other content: its line, then its children the same way.
      const lines: string[] = [];
      const shown = new Set<string>();
      renderChildren(before[i]!.children, node.children, depth + 1, lines, { ...ctx, shown });
      if (lines.some((l) => MARKER.test(l))) {
        out.push(`${indent}- ${lineOf(node)}`, ...lines);
        for (const r of shown) ctx.shown.add(r);
        cursor = i + 1;
        j++;
        continue;
      }
    }
    render(node, depth, out, ctx.whole, ctx.shown);
    j++;
  }
}

/** What changed between two snapshots, as text a reader applies to the one it holds. */
export interface SnapshotDelta {
  /** The elements changed or added, then the refs removed. */
  text: string;
  changed: number;
  added: number;
  removed: number;
}

/** The changes from `before` to `after` (both compact YAML), or undefined when nothing changed. */
export function snapshotDelta(before: string, after: string): SnapshotDelta | undefined {
  const old = entries(parseSnapshot(before));
  const now = entries(parseSnapshot(after));
  const added = new Set([...now.keys()].filter((r) => !old.has(r)));
  const removed = [...old.keys()].filter((r) => !now.has(r));
  const kept = [...now.keys()].filter((r) => old.has(r));
  const lineChanged = new Set(kept.filter((r) => r !== ROOT && old.get(r)!.line !== now.get(r)!.line));
  const contentChanged = new Set(kept.filter((r) => old.get(r)!.content !== now.get(r)!.content));
  const changed = kept.filter((r) => lineChanged.has(r) || contentChanged.has(r));
  if (!added.size && !removed.length && !changed.length) return undefined;
  const ctx = { whole: (ref: string) => added.has(ref), shown: new Set<string>() };
  const blocks = new Map<string, string[]>();
  for (const ref of contentChanged) {
    const lines: string[] = [];
    if (ref === ROOT) renderChildren(parseSnapshot(before), parseSnapshot(after), 0, lines, ctx);
    else {
      const a = old.get(ref)!.node!;
      const b = now.get(ref)!.node!;
      // A ref without what is inside it keeps its content: one that lost all of it has no
      // shorter form than the page itself.
      if (!b.children.length) return wholePage(after, changed.length, added.size, removed.length);
      lines.push(`- ${lineOf(b)}`);
      renderChildren(a.children, b.children, 1, lines, ctx);
    }
    blocks.set(ref, lines);
  }
  const lines: string[] = [];
  for (const ref of now.keys()) {
    if (ref === ROOT) continue;
    const block = blocks.get(ref);
    if (block) lines.push(...block);
    else if (lineChanged.has(ref) && !ctx.shown.has(ref)) lines.push(`- ${now.get(ref)!.line}`);
    // An added element comes whole inside its parent, whose content changed with it.
  }
  const gone = removed.map((r) => `- ${old.get(r)!.line}`);
  const top = blocks.get(ROOT);
  const text = [
    ...(lines.length ? ["# Changed or added:", ...lines] : []),
    ...(top ? ["# The page's top level:", ...top] : []),
    ...(gone.length ? ["# Removed:", ...gone] : []),
  ].join("\n");
  return { text, changed: changed.length, added: added.size, removed: removed.length };
}

/** The whole page as a delta, for a change the delta's forms cannot say. */
function wholePage(after: string, changed: number, added: number, removed: number): SnapshotDelta {
  return { text: `# The whole page:\n${after}`, changed, added, removed };
}

/**
 * The changes from `before` to `after`, `"none"` when nothing changed, or undefined when they
 * are more than half of `after` (the whole page is then cheaper to read than its changes).
 */
function smallDelta(before: string, after: string): SnapshotDelta | "none" | undefined {
  const delta = snapshotDelta(before, after);
  if (!delta) return "none";
  return delta.text.length > after.length / 2 ? undefined : delta;
}

/** The actions that answer with their changes when the page stays: they act on the page in place. */
const DELTA_TOOLS = new Set([
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_select_option",
  "browser_press_key",
  "browser_hover",
  "browser_drag",
  "browser_file_upload",
  "browser_mouse_click_xy",
  "browser_mouse_move_xy",
  "browser_mouse_drag_xy",
  "browser_mouse_wheel",
]);

/** Tools that change nothing on the page the model holds: the base stays after them. */
const READS = new Set([
  "browser_snapshot",
  "browser_read",
  "browser_console_messages",
  "browser_network_requests",
  "browser_network_request",
  "browser_take_screenshot",
  "browser_find",
  "browser_flows",
  "browser_wait_for",
]);

const HEADER =
  "# Changes since the last snapshot of this page: refs not listed are unchanged, a ref shown without what is inside it keeps its content, and `- unchanged [children=4-9]` stands for the 4th to 9th children the element had, as they were. browser_snapshot returns the whole page.";

const LINK = /^- \[Snapshot\]\(([^)]+)\)$/m;
const PAGE_URL = /^- Page URL: (.*)$/m;

/**
 * What each session's model holds of its page: the last whole compact snapshot it was given,
 * plus the changes sent since. Upstream answers an action with a link to the snapshot file, not
 * the snapshot: without changes inline, a model that wants to see what its click did calls
 * browser_snapshot and reads the whole page again.
 */
export class SnapshotDeltas {
  private readonly held = new Map<string, { url: string; yaml: string }>();

  /**
   * A tool's result went to the session: keep the page it showed when `whole` (browser_snapshot,
   * browser_read of the whole compact page), or drop what may be stale after anything but a read
   * or an action that stays on the page.
   */
  saw(session: string, tool: string, text: string, whole: boolean): void {
    const yaml = YAML_BLOCK.exec(text)?.[2];
    const url = PAGE_URL.exec(text)?.[1];
    // A table of contents starts with a comment line: not the page.
    if (whole && yaml !== undefined && url && !yaml.startsWith("# ")) this.held.set(session, { url, yaml });
    else if (!READS.has(tool) && !DELTA_TOOLS.has(tool)) this.held.delete(session);
  }

  /**
   * An action's result text with the page's changes since the model's copy, when the action
   * stayed on the page and the changes are at most half the compact page. `compactNow` is the
   * compact snapshot after the action (the snapshot file the result links to, compacted).
   */
  afterAction(session: string, tool: string, text: string, compactNow: (path: string) => string | undefined): string {
    const held = this.held.get(session);
    if (!DELTA_TOOLS.has(tool)) return text;
    const link = LINK.exec(text);
    const url = PAGE_URL.exec(text)?.[1];
    if (!held || !link || !url || url !== held.url) {
      // Another page: what the model holds is stale.
      if (url && held && url !== held.url) this.held.delete(session);
      return text;
    }
    const now = compactNow(link[1]!);
    if (now === undefined) return text;
    const delta = smallDelta(held.yaml, now);
    if (!delta) return text;
    this.held.set(session, { url, yaml: now });
    const body = delta === "none" ? "# The page did not change since the last snapshot." : `${HEADER}\n${delta.text}`;
    return text.replace(LINK, (line) => `\`\`\`yaml\n${body}\n\`\`\`\n${line}`);
  }

  /** The session ended. */
  forget(session: string): void {
    this.held.delete(session);
  }
}

/** What `SnapshotTracker.next` gives the reader: the whole compact page, its changes, or neither. */
export type SnapshotView =
  | { kind: "whole"; snapshot: string }
  | ({ kind: "changes"; snapshot: string } & SnapshotDelta)
  | { kind: "unchanged"; snapshot: string };

/**
 * The page a reader (a model, a log) holds, for a program that takes its own snapshots: give it
 * each snapshot as Playwright writes it (`page.ariaSnapshot({ mode: "ai" })`) and it answers
 * with what to show. The first snapshot, one of another URL, one asked for `whole`, or one whose
 * changes are more than half the compact page comes whole; otherwise only its changes, or
 * `unchanged`. Applying the changes to the page the reader holds gives `snapshot` exactly.
 * One tracker follows one page.
 */
export class SnapshotTracker {
  private held: { url: string; compact: string } | undefined;

  next(url: string, yaml: string, options: { whole?: boolean } = {}): SnapshotView {
    const compact = compactSnapshot(yaml);
    const held = this.held;
    this.held = { url, compact };
    if (!held || held.url !== url || options.whole) return { kind: "whole", snapshot: compact };
    const delta = smallDelta(held.compact, compact);
    if (!delta) return { kind: "whole", snapshot: compact };
    if (delta === "none") return { kind: "unchanged", snapshot: compact };
    return { kind: "changes", snapshot: compact, ...delta };
  }

  /** Forget the page the reader holds: the next snapshot comes whole. */
  reset(): void {
    this.held = undefined;
  }
}
