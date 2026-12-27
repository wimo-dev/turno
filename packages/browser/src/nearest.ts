import type { Page } from "patchright-core";
import { keyOfLine } from "./snapshot-compact.js";
import { within } from "./target-read.js";

/**
 * The elements on the page that come nearest to a target an action did not find (a stale ref, a
 * selector that matches nothing), so the agent can retry with one of them instead of taking a
 * whole snapshot and looking again.
 *
 * What was wanted comes from what the agent was shown: for a ref, its role and name the last time
 * a result showed it to the session (`SeenRefs`); for a selector, the role and the text it names
 * (`wantedOfSelector`). What is on the page now comes from one aria snapshot
 * (`page.ariaSnapshot({ mode: "ai" })`, the same call that writes every page snapshot, so it goes
 * through `maskSnapshots` and its refs are the ones an action resolves), taken only on this
 * error path and given `NEAREST_MS` in all: a page that answers later gets no candidates, and
 * the error comes back as it was.
 *
 * Candidates are matched on role and accessible name only, by bigram similarity (the Dice
 * coefficient over pairs of characters), and the block names each one by role, name and ref. The
 * value after a line's colon (what a field holds, a text node's text) is never read, so what was
 * typed into a field never reaches the block; the host still passes the block through its
 * redactor, as it does every snapshot.
 *
 * Off by default: `--nearest on` or `TURNO_BROWSER_NEAREST=on` turns it on (`nearestSetting`).
 */

/** The longest the lookup takes, snapshot included. */
export const NEAREST_MS = 500;

/** Most candidates a block lists. */
const MAX_CANDIDATES = 3;

/** Least name similarity a candidate needs. */
const FLOOR = 0.5;

/** Similarity given to a name that holds the other whole (`Sign in` and `Sign in to continue`). */
const CONTAINED = 0.7;

/** Weight of the same role in the ranking, on top of the name's similarity. */
const ROLE_WEIGHT = 0.25;

/** Shortest name that counts as held whole inside another one. */
const CONTAINED_MIN = 3;

const REF = /^(f\d+)?e\d+$/;

/** What the agent asked for: a role, a name, or both. */
export interface Wanted {
  role?: string;
  name?: string;
}

/** An element of the page now that comes near what was wanted. */
interface Candidate {
  ref: string;
  role: string;
  name: string;
  /** Why it is listed, in a few words. */
  reason: string;
  /** How near it comes, from 0 to 1 plus the role's weight; for ordering only. */
  score: number;
}

/** The candidates, and how many more elements matched as well as the last one listed. */
export interface Nearest {
  candidates: Candidate[];
  more: number;
}

/** Whether the server adds candidates: `--nearest` wins over `TURNO_BROWSER_NEAREST`; off when neither says. */
export function nearestSetting(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (flag ?? env.TURNO_BROWSER_NEAREST ?? "").trim().toLowerCase();
  return value === "on" || value === "true" || value === "1";
}

/** A snapshot key's name as plain text: `"Sign in"` is `Sign in`. */
function unquote(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (!name.startsWith('"')) return name;
  try {
    return JSON.parse(name) as string;
  } catch {
    return name.slice(1, -1);
  }
}

/** Most refs `SeenRefs` keeps per session; the oldest go first. */
const SEEN_MAX = 20_000;

const REF_ATTR = /^\[ref=((?:f\d+)?e\d+)\]$/;

/** An element a snapshot line names: its ref, role and plain name. Never what follows the key's colon. */
interface RefLine {
  ref: string;
  role: string;
  name?: string;
}

/** The element of one snapshot line, quoted key or not, when it has a ref. */
function refLine(line: string): RefLine | undefined {
  const key = keyOfLine(line);
  if (!key) return undefined;
  let ref: string | undefined;
  for (const a of key.attrs) ref ??= REF_ATTR.exec(a)?.[1];
  if (!ref) return undefined;
  const name = unquote(key.name);
  return { ref, role: key.role, ...(name ? { name } : {}) };
}

/** The elements of a snapshot in JSON (`ariaSnapshotJSON`): the nodes with a string role and ref. */
function* jsonRefs(node: unknown, depth = 0): Generator<RefLine> {
  if (depth > 200 || !node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) yield* jsonRefs(n, depth + 1);
    return;
  }
  const n = node as Record<string, unknown>;
  if (typeof n.ref === "string" && REF.test(n.ref) && typeof n.role === "string")
    yield { ref: n.ref, role: n.role, ...(typeof n.name === "string" && n.name ? { name: n.name } : {}) };
  for (const v of Object.values(n)) if (v && typeof v === "object") yield* jsonRefs(v, depth + 1);
}

/**
 * The role and name of every ref each session was shown, in a snapshot (YAML or JSON), in the
 * changes after an action, or in a list of nearest elements, so a ref of an element that has since
 * gone can still be told. Only the key of a line is read (role, quoted name, ref): never what
 * follows its colon.
 */
export class SeenRefs {
  private readonly seen = new Map<string, Map<string, Wanted>>();

  /** A result the session got: remembers the refs its text names. */
  saw(session: string, text: string): void {
    let refs = this.seen.get(session);
    const keep = (line: RefLine) => {
      refs ??= new Map();
      refs.delete(line.ref);
      refs.set(line.ref, { role: line.role, ...(line.name ? { name: line.name } : {}) });
      if (refs.size > SEEN_MAX) refs.delete(refs.keys().next().value!);
    };
    const trimmed = text.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        for (const line of jsonRefs(JSON.parse(trimmed))) keep(line);
      } catch {
        /* not JSON after all: read its lines */
      }
    }
    for (const raw of text.split("\n")) {
      if (!raw.includes("[ref=")) continue;
      const line = refLine(raw);
      if (line) keep(line);
    }
    if (refs?.size) this.seen.set(session, refs);
  }

  /** What `ref` was when the session last saw it. */
  get(session: string, ref: string): Wanted | undefined {
    return this.seen.get(session)?.get(ref);
  }

  /** The session ended. */
  forget(session: string): void {
    this.seen.delete(session);
  }
}

/** Tags whose role a selector names by its tag alone. */
const TAG_ROLES: Readonly<Record<string, string>> = {
  a: "link",
  button: "button",
  select: "combobox",
  textarea: "textbox",
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
  h6: "heading",
};

/** A quoted or bare argument: `"Sign in"`, `'Sign in'`, `Sign in`. */
const ARG = String.raw`(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\]\)"']+))`;

function argOf(m: RegExpExecArray, at: number): string | undefined {
  const v = m[at] ?? m[at + 1] ?? m[at + 2];
  return v?.replace(/\\(.)/g, "$1").trim() || undefined;
}

/** An id or a class as words: `login-button` and `loginButton` are `login button`. */
function wordsOfId(id: string): string {
  return id
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[-_.]+/g, " ")
    .trim();
}

/**
 * The role and text a selector names, as far as its own words say: `text=` and `role=` selectors,
 * `:has-text()` and `:text()`, the `aria-label`, `title`, `placeholder`, `alt` and `name`
 * attributes, and at last an id (`#sign-in` is `sign in`). Undefined for a selector that names
 * no text, whose nearest elements cannot be told.
 */
export function wantedOfSelector(selector: string): Wanted | undefined {
  const s = selector.trim();
  let role: string | undefined;
  let name: string | undefined;
  const roleSel = /^(?:internal:)?role=([a-z]+)/i.exec(s);
  if (roleSel) role = roleSel[1]!.toLowerCase();
  else {
    const tag = /^([a-z][a-z0-9]*)\b/i.exec(s)?.[1]?.toLowerCase();
    if (tag && Object.hasOwn(TAG_ROLES, tag)) role = TAG_ROLES[tag];
  }
  // A `text=` selector is its text whole: quoted (`text="Buy (USD)"`), or the rest of the selector.
  const text = /^(?:internal:)?text=(.*)$/is.exec(s)?.[1]?.trim();
  if (text) {
    const quoted = /^(["'])((?:\\.|(?!\1).)*)\1[is]?$/.exec(text);
    name = (quoted ? quoted[2]!.replace(/\\(.)/g, "$1") : text).trim() || undefined;
  }
  const patterns: RegExp[] = [
    new RegExp(String.raw`\[name=${ARG}[is]?\]`, "i"),
    new RegExp(String.raw`:(?:has-text|text|text-is)\(${ARG}\)`, "i"),
    new RegExp(String.raw`\[(?:aria-label|title|placeholder|alt)=${ARG}\]`, "i"),
  ];
  for (const re of text ? [] : patterns) {
    const m = re.exec(s);
    if (m) {
      name = argOf(m, 1);
      if (name) break;
    }
  }
  if (!name) {
    const id = /#([A-Za-z][\w-]*)/.exec(s)?.[1];
    if (id) name = wordsOfId(id) || undefined;
  }
  if (!name) return undefined;
  return { ...(role ? { role } : {}), name };
}

/** The longest part of a name compared: a longer name is cut there, so one comparison stays short. */
const NAME_CHARS = 120;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim().slice(0, NAME_CHARS);

function bigrams(s: string): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const pair = s.slice(i, i + 2);
    out.set(pair, (out.get(pair) ?? 0) + 1);
  }
  return out;
}

/** A name ready to compare: normalized and cut (`NAME_CHARS`), with its bigrams. */
interface Prepared {
  text: string;
  pairs: Map<string, number>;
}

function prepare(name: string): Prepared {
  const text = norm(name);
  return { text, pairs: bigrams(text) };
}

function alike(x: Prepared, y: Prepared): number {
  if (x.text === y.text) return 1;
  if (x.text.length < 2 || y.text.length < 2) return 0;
  const [few, many] = x.pairs.size <= y.pairs.size ? [x.pairs, y.pairs] : [y.pairs, x.pairs];
  let common = 0;
  for (const [pair, n] of few) common += Math.min(n, many.get(pair) ?? 0);
  const dice = (2 * common) / (x.text.length - 1 + (y.text.length - 1));
  const [shorter, longer] = x.text.length <= y.text.length ? [x.text, y.text] : [y.text, x.text];
  return shorter.length >= CONTAINED_MIN && longer.includes(shorter) ? Math.max(dice, CONTAINED) : dice;
}

/**
 * How alike two names are, from 0 to 1: the Dice coefficient of their bigrams, case and spacing
 * aside, over their first `NAME_CHARS` characters.
 */
export function similarity(a: string, b: string): number {
  return alike(prepare(a), prepare(b));
}

function why(wanted: Wanted, role: string, sim: number): string {
  const sameName = sim >= 1;
  const alike = `name ${Math.round(sim * 100)}% alike`;
  if (!wanted.role) return sameName ? "same name" : alike;
  if (wanted.role === role) return sameName ? "same role and name" : `same role, ${alike}`;
  const other = `a ${role}, not a ${wanted.role}`;
  return sameName ? `same name, ${other}` : `${other}, ${alike}`;
}

/** How many lines `nearestIn` reads between two looks at the clock. */
const CLOCK_EVERY = 256;

/**
 * The elements of `yaml` (an aria snapshot of the page now) nearest to `wanted`, best first, at
 * most `MAX_CANDIDATES`. Only elements with a ref and a name count; `exclude` (the ref that was
 * not found) never does. Past `until` it stops and finds nothing: a late list is no list.
 */
export function nearestIn(yaml: string, wanted: Wanted, exclude?: string, until = Infinity): Nearest {
  const none: Nearest = { candidates: [], more: 0 };
  if (!wanted.name) return none;
  const target = prepare(wanted.name);
  const found: Candidate[] = [];
  const lines = yaml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (i % CLOCK_EVERY === 0 && Date.now() > until) return none;
    const raw = lines[i]!;
    if (!raw.includes("[ref=")) continue;
    const line = refLine(raw);
    if (!line?.name || line.ref === exclude) continue;
    const sim = alike(target, prepare(line.name));
    if (sim < FLOOR) continue;
    const score = sim + (wanted.role && wanted.role === line.role ? ROLE_WEIGHT : 0);
    found.push({ ref: line.ref, role: line.role, name: line.name, reason: why(wanted, line.role, sim), score });
  }
  if (Date.now() > until) return none;
  // Best first; the page's order among equals (Array.prototype.sort is stable).
  found.sort((a, b) => b.score - a.score);
  const candidates = found.slice(0, MAX_CANDIDATES);
  const last = candidates[candidates.length - 1];
  const more = last ? found.slice(MAX_CANDIDATES).filter((c) => c.score === last.score).length : 0;
  return { candidates, more };
}

/** The heading of the block under an error, `### Nearest on the page` (`notes.ts`). */
export const NEAREST_HEADING = "Nearest on the page";

/** The candidates as the lines of the block under an error. Role, name and ref only. */
export function nearestBlock(nearest: Nearest): string | undefined {
  if (!nearest.candidates.length) return undefined;
  const lines = nearest.candidates.map((c) => `- ${c.role} ${JSON.stringify(c.name)} [ref=${c.ref}]: ${c.reason}`);
  if (nearest.more) lines.push(`- and ${nearest.more} more like the last one`);
  return lines.join("\n");
}

/** The errors that say a target is not on the page, with the target in them: one line each. */
const MISSING: readonly RegExp[] = [
  /^Ref ((?:f\d+)?e\d+) not found in the current page snapshot\./,
  /^No element on the page has the ref ((?:f\d+)?e\d+) now\./,
  /^"(.+)" does not match any elements\.?$/,
  /^No element matches (.+) on the page now \(/,
  // `diagnose.ts`: the element went while the action waited for it.
  /^(?:ELEMENT_GONE: )?Could not (?:click|hover over|type into|select an option in|drag|act on) (.+?): the element is no longer on the page\.$/,
];

/**
 * The target an error says is not on the page: a ref, or the selector as the agent wrote it.
 * Only the error itself is read: the first line of its `### Error` section, or the first line of
 * a result without one. Undefined for any other error.
 */
export function missingTarget(result: string): string | undefined {
  const at = result.indexOf("### Error\n");
  const first = (at >= 0 ? result.slice(at + "### Error\n".length) : result).split("\n")[0]!.trim();
  for (const re of MISSING) {
    const m = re.exec(first);
    if (m) return m[1];
  }
  return undefined;
}

/** What was wanted, from the target an error names and what the session was shown of a ref. */
export function wantedOf(target: string, seen: (ref: string) => Wanted | undefined): Wanted | undefined {
  return REF.test(target) ? seen(target) : wantedOfSelector(target);
}

/** The candidates for the JSON form of a result (`turno.nearest`). */
export function nearestJson(nearest: Nearest): { ref: string; role: string; name: string; reason: string }[] {
  return nearest.candidates.map(({ ref, role, name, reason }) => ({ ref, role, name, reason }));
}

/**
 * The page's elements nearest to `wanted`, from one aria snapshot taken before `until`. None when
 * the page does not answer in time, closes or navigates away: the error stands as it was, and
 * the snapshot that is still running ends on its own.
 */
export async function nearestOnPage(
  page: Page,
  wanted: Wanted,
  exclude: string | undefined,
  until: number = Date.now() + NEAREST_MS,
): Promise<Nearest> {
  const none: Nearest = { candidates: [], more: 0 };
  const left = until - Date.now();
  if (!wanted.name || left <= 0 || page.isClosed()) return none;
  try {
    const taken = page.ariaSnapshot({ mode: "ai", timeout: left });
    // A late snapshot that fails later is nobody's error.
    taken.catch(() => {});
    const yaml = await within(taken, until);
    return yaml === "late" ? none : nearestIn(yaml, wanted, exclude, until);
  } catch {
    return none;
  }
}
