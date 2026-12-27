import { createHash } from "node:crypto";

/**
 * Patches to the driver: what turno-browser may change in patchright-core, and how a change is checked
 * before it applies. Each patch lives in its own file in this folder, has its own setting (off by
 * default) and is applied in memory, never on disk. A patch applies whole or not at all.
 */

/**
 * The one file turno edits, pinned to the patchright-core version turno-browser ships (its exact
 * dependency, which npm-shrinkwrap.json pins for installs). A file with another hash gets no edit.
 */
export const DRIVER_FILE = {
  package: "patchright-core",
  version: "1.66.1",
  path: "lib/coreBundle.js",
  sha256: "66f9d9038b9520bd0e1e0f28aff871c7bb4dbae5f3bdb40f162e9482bf6944a9",
} as const;

/** Text that must occur exactly once in the pinned file, and what replaces it. */
interface DriverEdit {
  anchor: string;
  replacement: string;
}

export interface DriverPatch {
  /** Lowercase words joined by dashes; the marker in the edited source and the name doctor shows. */
  id: string;
  /** The setting that turns it on, as the server's flag. */
  setting: string;
  /** Why the driver needs the change, in one sentence. */
  reason: string;
  edits: readonly DriverEdit[];
  /** What the edited driver needs from turno-browser, made ready before the driver loads. */
  prepare?: () => void;
}

/** Why a patch did not apply; late and error come from the load hook, not from the file. */
type Unavailable = "version" | "format" | "anchor" | "overlap" | "license" | "late" | "error";

export type PatchOutcome = { id: string; applied: true } | { id: string; applied: false; why: Unavailable };

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const SETTING = /^--[a-z][a-z0-9-]*$/;
/** Shorter anchors match by chance too easily, in this file or in the next version of it. */
const MIN_ANCHOR = 24;
const COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const LICENSE_TEXT = /copyright|license/i;

/** The comment every replacement carries, so an edited line names the patch that made it. */
export function marker(id: string): string {
  return `/* turno: ${id} */`;
}

export function sha256(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

/** What is wrong with a patch's own shape, before any source is read; empty when it is well formed. */
export function patchProblems(patch: DriverPatch): string[] {
  const out: string[] = [];
  if (!ID.test(patch.id)) out.push(`${patch.id}: the id must be lowercase words joined by dashes`);
  if (!SETTING.test(patch.setting)) out.push(`${patch.id}: the setting must be a server flag such as --name`);
  if (!patch.reason.trim()) out.push(`${patch.id}: a patch says why the driver needs it`);
  if (patch.edits.length === 0) out.push(`${patch.id}: a patch has at least one edit`);
  patch.edits.forEach((edit, i) => {
    if (edit.anchor.length < MIN_ANCHOR)
      out.push(`${patch.id}: edit ${i + 1} has an anchor under ${MIN_ANCHOR} characters`);
    if (!edit.replacement.includes(marker(patch.id)))
      out.push(`${patch.id}: edit ${i + 1} does not carry ${marker(patch.id)}`);
    if (edit.replacement === edit.anchor) out.push(`${patch.id}: edit ${i + 1} changes nothing`);
  });
  return out;
}

function occurrences(source: string, text: string): number[] {
  const at: number[] = [];
  for (let i = source.indexOf(text); i !== -1; i = source.indexOf(text, i + 1)) at.push(i);
  return at;
}

/**
 * Where the file's license and copyright notices are: every comment that names one, whole. A
 * comment-like run inside a string counts too, which only keeps more of the file out of reach.
 */
function licenseRanges(source: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of source.matchAll(COMMENT)) {
    if (LICENSE_TEXT.test(m[0])) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

/**
 * Applies the patches that are on to the source of the pinned file. The source must hash to the
 * pinned value; each anchor must occur exactly once in the unedited source, apart from every other
 * anchor; no edit may touch a comment that holds a license or copyright notice; and ids and
 * settings are unique. A patch that fails any of these
 * applies none of its edits, and the others still apply.
 */
export function applyDriverPatches(
  source: string,
  patches: readonly DriverPatch[],
  pinned: string = DRIVER_FILE.sha256,
): { source: string; outcomes: PatchOutcome[] } {
  if (sha256(source) !== pinned) {
    return { source, outcomes: patches.map((p) => ({ id: p.id, applied: false, why: "version" })) };
  }
  type Placed = { start: number; end: number; replacement: string; id: string };
  const placedBy = new Map<string, Placed[]>();
  const outcomes: PatchOutcome[] = [];
  let ranges: Array<[number, number]> | undefined;
  const notices = (): Array<[number, number]> => {
    ranges ??= licenseRanges(source);
    return ranges;
  };
  const ids = new Set<string>();
  const settings = new Set<string>();
  for (const patch of patches) {
    const placed: Placed[] = [];
    // A second patch with the same id or setting is refused, whatever it would edit.
    let why: Unavailable | undefined =
      patchProblems(patch).length > 0 || ids.has(patch.id) || settings.has(patch.setting) ? "format" : undefined;
    ids.add(patch.id);
    settings.add(patch.setting);
    for (const edit of why ? [] : patch.edits) {
      const at = occurrences(source, edit.anchor);
      if (at.length !== 1) {
        why = "anchor";
        break;
      }
      const start = at[0]!;
      const end = start + edit.anchor.length;
      if (notices().some(([a, b]) => start < b && a < end)) {
        why = "license";
        break;
      }
      placed.push({ start, end, replacement: edit.replacement, id: patch.id });
    }
    if (!why) {
      const others = [...placedBy.values()].flat();
      const all = [...others, ...placed];
      const clash = placed.some((a) => all.some((b) => a !== b && a.start < b.end && b.start < a.end));
      if (clash) why = "overlap";
    }
    if (why) {
      outcomes.push({ id: patch.id, applied: false, why });
    } else {
      placedBy.set(patch.id, placed);
      outcomes.push({ id: patch.id, applied: true });
    }
  }
  const edits = [...placedBy.values()].flat().sort((a, b) => b.start - a.start);
  let out = source;
  for (const e of edits) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  return { source: out, outcomes };
}
