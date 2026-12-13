import { sections, textOf } from "./batch.js";
import type { ToolResult } from "./upstream.js";

/** A Page section's lines that only name the page, which a turno tool writes itself. */
const NAMES_PAGE = /^- Page (URL|Title): /;
const URL_LINE = "- Page URL: ";
/** Upstream's link to new console entries: one line (`#L4`) or a range (`#L4-L9`) of a log file. */
const ENTRIES = /^- New console entries: (.+)#L(\d+)(?:-L(\d+))?$/;

/** How the host's result treats a URL, so a URL in clear and one already masked compare. */
export interface ApplyOptions {
  json: boolean;
  /** Masks text as the result is masked before it leaves (`Redactor.text`). */
  mask: (text: string) => string;
  /** The current tab's URL, unmasked; undefined when there is none. */
  current: string | undefined;
}

/**
 * What upstream reports once, in the result of the stock call that sees it, and never again: the
 * Page section's lines past the URL and title (the console's error and warning count, a status
 * that is not 2xx, a crashed page) when the tab's header changed, and the Events lines (new
 * console entries, downloads). A turno tool that runs stock steps (a batch, a replay, an act run,
 * a snapshot it reads) keeps only part of each step's result, so `note` takes them from every
 * step and `apply` adds to the tool's text result what it left out.
 */
export class StepReports {
  /** The body of the last Page section a step reported: the tab's header as last reported. */
  private page: string | undefined;
  /** Every step's Events lines, in order; the same line from two steps is two events. */
  private readonly events: string[] = [];

  /** Takes the Page and Events sections of a step's result. */
  note(result: ToolResult): void {
    const parts = sections(textOf(result));
    const page = parts.get("Page");
    if (page) this.page = page;
    this.events.push(...lines(parts.get("Events")));
  }

  /**
   * The tool's result with what its steps reported and it left out. The last reported Page lines
   * past the name go into a Page section that names the same URL and nothing else (a Page
   * section with lines of its own is the current header and stays), or into a new Page section
   * when the result has none and the report is of the current tab's URL. URLs compare after the
   * result's masking. The Events section holds every step's lines and its own, in order, with the
   * console entries of one log file that follow each other joined into one range. A JSON result
   * is left as it is.
   */
  apply(result: ToolResult, options: ApplyOptions): ToolResult {
    if (options.json) return result;
    const at = result.content.findIndex((c) => c.type === "text");
    if (at < 0) return result;
    let text = (result.content[at] as { text: string }).text;
    const before = text;

    const reported = this.page?.split("\n") ?? [];
    const extra = reported.filter((line) => !NAMES_PAGE.test(line));
    const reportedUrl = reported.find((line) => line.startsWith(URL_LINE));
    const same = (url: string | undefined) =>
      url !== undefined &&
      reportedUrl !== undefined &&
      (url === reportedUrl || options.mask(url) === options.mask(reportedUrl));
    if (extra.length) {
      const own = sectionBody(text, "Page");
      if (own === undefined) {
        if (options.current !== undefined && same(`${URL_LINE}${options.current}`))
          text = `${text}\n### Page\n${this.page}`;
      } else {
        const ownLines = lines(own);
        if (ownLines.every((line) => NAMES_PAGE.test(line)) && same(ownLines.find((l) => l.startsWith(URL_LINE))))
          text = replaceBody(text, "Page", [...ownLines, ...extra]);
      }
    }

    const own = lines(sectionBody(text, "Events"));
    // The result's own lines came from its steps; one that did not is kept, after theirs.
    const left = [...this.events];
    const extraOwn = own.filter((line) => {
      const i = left.indexOf(line);
      if (i < 0) return true;
      left.splice(i, 1);
      return false;
    });
    const events = joinRanges([...this.events, ...extraOwn]);
    if (events.length && events.join("\n") !== own.join("\n"))
      text =
        sectionBody(text, "Events") === undefined
          ? `${text}\n### Events\n${events.join("\n")}`
          : replaceBody(text, "Events", events);

    if (text === before) return result;
    const content = [...result.content];
    content[at] = { type: "text", text };
    return { ...result, content };
  }
}

function lines(body: string | undefined): string[] {
  return (body ?? "").split("\n").filter((line) => line.trim());
}

/** Console entries of one log file that follow each other (`#L1`, `#L2-L5`) become one range. */
function joinRanges(events: string[]): string[] {
  const out: string[] = [];
  let last: { file: string; from: number; to: number; at: number } | undefined;
  for (const line of events) {
    const m = ENTRIES.exec(line);
    if (!m) {
      out.push(line);
      last = undefined;
      continue;
    }
    const file = m[1] as string;
    const from = Number(m[2]);
    const to = m[3] === undefined ? from : Number(m[3]);
    if (last && last.file === file && from === last.to + 1) {
      last.to = to;
      out[last.at] = `- New console entries: ${file}#L${last.from}-L${last.to}`;
      continue;
    }
    last = { file, from, to, at: out.length };
    out.push(line);
  }
  return out;
}

/** Where a `### <title>` section's body is: after its heading, up to the next section or the end. */
function sectionRange(text: string, title: string): { start: number; end: number } | undefined {
  const head = text.startsWith(`### ${title}\n`) ? 0 : text.indexOf(`\n### ${title}\n`);
  if (head < 0) return undefined;
  const start = head === 0 ? `### ${title}\n`.length : head + `\n### ${title}\n`.length;
  const next = text.indexOf("\n### ", start - 1);
  return { start, end: next < 0 ? text.length : Math.max(start, next) };
}

function sectionBody(text: string, title: string): string | undefined {
  const range = sectionRange(text, title);
  return range ? text.slice(range.start, range.end) : undefined;
}

/** The text with the body of its `### <title>` section replaced by `body`. */
function replaceBody(text: string, title: string, body: string[]): string {
  const range = sectionRange(text, title);
  if (!range) return text;
  const rest = text.slice(range.end);
  return `${text.slice(0, range.start)}${body.join("\n")}${rest && !rest.startsWith("\n") ? "\n" : ""}${rest}`;
}
