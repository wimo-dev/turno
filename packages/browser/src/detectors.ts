import { BLOCK_VENDORS, CHALLENGE_PHRASES, type ChallengeKind } from "./challenge-markers.js";

/**
 * Pure parsers for the bench targets. They take page HTML (as returned by `page.content()`)
 * and never touch the network, so tests run them on saved snippets.
 */

type TestStatus = "pass" | "fail" | "warn" | "untriggered";

interface DetectorTest {
  name: string;
  status: TestStatus;
  note: string;
}

export interface RebrowserResult {
  tests: DetectorTest[];
  passed: number;
  failed: number;
  warned: number;
  untriggered: number;
}

export interface SannysoftResult {
  rows: { name: string; status: "pass" | "fail" }[];
  passed: number;
  failed: number;
  failedNames: string[];
}

export interface ChallengeResult {
  title: string;
  markers: string[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** Drops comments, scripts, styles and templates: markup that is never shown as text. */
function stripInvisible(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, " ");
}

/** Visible-ish text of an HTML fragment, whitespace collapsed. */
export function textOf(html: string): string {
  return decodeEntities(stripInvisible(html).replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function rowsOf(html: string): string[] {
  return [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)].map((m) => m[1]!);
}

function cellsOf(rowHtml: string): { attrs: string; inner: string }[] {
  return [...rowHtml.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td\s*>/gi)].map((m) => ({ attrs: m[1]!, inner: m[2]! }));
}

const STATUS_BY_MARK: [string, TestStatus][] = [
  ["\u{1F7E2}", "pass"], // green circle
  ["\u{1F534}", "fail"], // red circle
  ["\u{1F7E1}", "warn"], // yellow circle
  ["⚪", "untriggered"], // white circle
];

/** Parses the result table of https://bot-detector.rebrowser.net/. */
export function parseRebrowser(html: string): RebrowserResult {
  const start = html.search(/<table\b[^>]*id=["']detections-table["']/i);
  const tests: DetectorTest[] = [];
  if (start >= 0) {
    const end = html.indexOf("</table", start);
    const table = html.slice(start, end < 0 ? undefined : end);
    for (const row of rowsOf(table)) {
      const cells = cellsOf(row);
      if (cells.length < 1) continue;
      const label = textOf(cells[0]!.inner);
      const mark = STATUS_BY_MARK.find(([m]) => label.startsWith(m));
      if (!mark) continue;
      const name = label.slice(mark[0].length).replace(/^️/, "").trim();
      const notesHtml = (cells[2]?.inner ?? "").replace(/<pre\b[\s\S]*?<\/pre\s*>/gi, " ");
      const note = textOf(notesHtml).replace(/^[\u{1F534}\u{1F7E1}\u{1F7E2}⚪]️?\s*/u, "");
      tests.push({ name, status: mark[1], note: note.length > 200 ? `${note.slice(0, 197)}...` : note });
    }
  }
  const count = (s: TestStatus) => tests.filter((t) => t.status === s).length;
  return {
    tests,
    passed: count("pass"),
    failed: count("fail"),
    warned: count("warn"),
    untriggered: count("untriggered"),
  };
}

/** Counts the passed and failed rows of https://bot.sannysoft.com/. */
export function parseSannysoft(html: string): SannysoftResult {
  const rows: SannysoftResult["rows"] = [];
  for (const row of rowsOf(stripInvisible(html))) {
    const cells = cellsOf(row);
    if (cells.length < 2) continue;
    let status: "pass" | "fail" | undefined;
    for (const cell of cells.slice(1)) {
      const cls = /\bclass=["']([^"']*)["']/i.exec(cell.attrs)?.[1] ?? "";
      const words = cls.split(/\s+/);
      if (words.includes("failed")) status = "fail";
      else if (words.includes("passed") && status === undefined) status = "pass";
    }
    if (status) rows.push({ name: textOf(cells[0]!.inner), status });
  }
  const failedNames = rows.filter((r) => r.status === "fail").map((r) => r.name);
  return { rows, passed: rows.length - failedNames.length, failed: failedNames.length, failedNames };
}

/** Every phrase of every kind and language (`challenge-markers.ts`), in plain form. */
export const CHALLENGE_MARKERS: string[] = [...new Set(CHALLENGE_PHRASES.flatMap((g) => g.phrases))];

/** Text in the form the phrases are written in: lower case, no accents, straight apostrophes. */
function plain(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ");
}

function titleOf(html: string): string {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  return m ? textOf(m[1]!) : "";
}

function bodyText(html: string): string {
  return textOf(/<body\b[^>]*>([\s\S]*)<\/body\s*>/i.exec(html)?.[1] ?? html);
}

/** The phrases and vendor marks in `text` (plain form), phrases first. */
function markersIn(text: string): string[] {
  return [
    ...CHALLENGE_MARKERS.filter((m) => text.includes(m)),
    ...BLOCK_VENDORS.filter((v) => v.pattern.test(text)).map((v) => v.marker),
  ];
}

/** Looks for challenge phrases and vendor marks in the page's visible text and title (not in scripts). */
export function detectChallenge(html: string): ChallengeResult {
  const title = titleOf(html);
  return { title, markers: markersIn(plain(`${title} ${bodyText(html)}`)) };
}

export type { ChallengeKind };

/** The kind of each phrase. */
const KIND_OF = new Map<string, ChallengeKind>(
  CHALLENGE_PHRASES.flatMap((g) => g.phrases.map((p) => [p, g.kind] as const)),
);

/**
 * A locked account outranks a block, which outranks a request to prove it is you, which outranks
 * a captcha; a session that ended ranks last (a sign-in page can show any of the others).
 */
const RANK: Record<ChallengeKind, number> = { locked: 5, block: 4, verify: 3, captcha: 2, "signed-out": 1 };

/** Challenge pages are short: past this much visible text a phrase in the body is an article. */
const SHORT_PAGE = 1500;

/**
 * The challenge a page shows, for the reputation log and the agent: its kind and the phrases
 * and vendor marks that matched. Undefined for a normal page. A phrase counts in the title, or
 * in the visible text of a short page, so an article that mentions a captcha is not one. A page
 * with only a vendor's mark is a block.
 */
export function classifyChallenge(html: string): { kind: ChallengeKind; markers: string[] } | undefined {
  const title = plain(titleOf(html));
  const body = plain(bodyText(html));
  const short = body.length <= SHORT_PAGE;
  const markers = [...new Set([...markersIn(title), ...(short ? markersIn(body) : [])])];
  if (!markers.length) return undefined;
  const kinds = markers.map((m) => KIND_OF.get(m)).filter((k) => k !== undefined);
  const kind = kinds.reduce<ChallengeKind>((best, k) => (RANK[k] > RANK[best] ? k : best), kinds[0] ?? "block");
  // Report order: phrases in table order, then vendor marks.
  const order = [...CHALLENGE_MARKERS, ...BLOCK_VENDORS.map((v) => v.marker)];
  return { kind, markers: markers.sort((a, b) => order.indexOf(a) - order.indexOf(b)) };
}
