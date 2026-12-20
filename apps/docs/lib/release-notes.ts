import type { ReleasePage } from "@/lib/releases";

/*
 * What a release page says about itself, read from its own MDX: the title of its first
 * <Highlight>, the bold phrases of its opening paragraph and how many items each section of
 * changes holds. The release head, the list of releases and the counts at the top of a page are
 * drawn from these, so nothing about a version is typed twice. Old pages lack some sections and
 * every field is optional.
 */

export interface ReleaseTerm {
  text: string;
  href?: string;
  /** The phrase was written as code (`browser_capture`). */
  code: boolean;
  /** It links where one of the page's highlights links. */
  highlight: boolean;
}

export interface ReleaseSection {
  id: string;
  title: string;
  count: number;
}

export interface ReleaseNotes {
  /** The title of the first highlight: the line under the version number. */
  headline?: string;
  /** The bold phrases of the opening paragraph, in order, at most five. */
  terms: ReleaseTerm[];
  /** The sections of changes with at least one item, in page order. */
  sections: ReleaseSection[];
}

/** Sections that are not a list of changes: how to upgrade, where to read more, version notes. */
const NOT_CHANGES = new Set(["upgrade", "links", "versions", "packages"]);

const MAX_TERMS = 5;
/** A bold sentence is emphasis, not the name of a change: chips hold short phrases only. */
const MAX_TERM_LENGTH = 44;

/** A product's own name says nothing about what changed in it. */
const PRODUCT_NAMES = new Set(["turno", "turno-cli", "turno-browser"]);

/** The file as written; the processed Markdown, which keeps the components as JSX, if the file is not on disk. */
async function sourceText(page: ReleasePage): Promise<string> {
  try {
    return await page.data.getText("raw");
  } catch {
    return page.data.getText("processed");
  }
}

const notesCache = new Map<string, Promise<ReleaseNotes>>();

export function releaseNotes(page: ReleasePage): Promise<ReleaseNotes> {
  const key = page.url;
  let notes = notesCache.get(key);
  if (!notes) {
    notes = sourceText(page).then((text) => parseNotes(text, page.data.toc.map((item) => item.url)));
    notesCache.set(key, notes);
  }
  return notes;
}

/** The lines of the page outside its frontmatter and its fenced code. */
function proseLines(text: string): string[] {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (!fence || mark.startsWith(fence))) {
      fence = fence ? undefined : mark;
      continue;
    }
    if (!fence) lines.push(line);
  }
  return lines;
}

const HIGHLIGHT = /<Highlight((?:\s+[A-Za-z]+=(?:"[^"]*"|'[^']*'))*)\s*\/?>/g;

function attributes(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of source.matchAll(/([A-Za-z]+)=(?:"([^"]*)"|'([^']*)')/g)) out[m[1]!] = decode(m[2] ?? m[3] ?? "");
  return out;
}

function decode(value: string): string {
  return value
    .replace(/&#x22;|&quot;/g, '"')
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** github-slugger's ids for plain headings, as Fumadocs gives them. */
function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

function parseNotes(text: string, tocUrls: string[]): ReleaseNotes {
  const lines = proseLines(text);
  const prose = lines.join("\n");
  const highlights = [...prose.matchAll(HIGHLIGHT)].map((m) => attributes(m[1] ?? ""));
  const highlightLinks = new Set(highlights.map((h) => h.href).filter(Boolean));

  // The opening paragraph: the first block of plain text, before any heading or component.
  const blocks = prose.split(/\n\s*\n/).map((block) => block.trim());
  const opening = blocks.find((block) => block && !/^(#|<|import |export |[-*+] |>|\|)/.test(block));
  const terms: ReleaseTerm[] = [];
  for (const m of opening?.matchAll(/\*\*(.+?)\*\*/g) ?? []) {
    const inner = m[1]!.trim();
    const link = /^\[(.+)\]\(([^)\s]+)\)$/.exec(inner);
    const label = (link ? link[1]! : inner).trim();
    const code = /^`[^`]+`$/.test(label);
    const plain = label.replace(/`/g, "");
    if (!plain || plain.length > MAX_TERM_LENGTH || PRODUCT_NAMES.has(plain)) continue;
    if (terms.some((term) => term.text.toLowerCase() === plain.toLowerCase())) continue;
    terms.push({
      // As written: a phrase can start with a name kept in lower case (turno, mcpd).
      text: plain,
      href: link?.[2],
      code,
      highlight: link ? highlightLinks.has(link[2]!) : false,
    });
    if (terms.length === MAX_TERMS) break;
  }

  // Each h2 and what it holds: highlights are counted as components, other sections by their
  // items (a list item at the left margin; nested ones belong to the item above them).
  const sections: ReleaseSection[] = [];
  let current: { title: string; id: string; items: number; highlights: number } | undefined;
  const close = () => {
    if (!current) return;
    const count = current.highlights || current.items;
    if (count > 0 && !NOT_CHANGES.has(current.id) && tocUrls.includes(`#${current.id}`)) {
      sections.push({ id: current.id, title: current.title, count });
    }
  };
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*(?:\[#([^\]]+)\])?\s*$/.exec(line);
    if (heading) {
      close();
      const title = heading[1]!.replace(/[`*_]/g, "");
      current = { title, id: heading[2] ?? slug(title), items: 0, highlights: 0 };
      continue;
    }
    if (!current) continue;
    if (/^<Highlight[\s>]/.test(line)) current.highlights += 1;
    else if (/^[-*+]\s/.test(line)) current.items += 1;
  }
  close();

  return { headline: highlights[0]?.title, terms, sections };
}
