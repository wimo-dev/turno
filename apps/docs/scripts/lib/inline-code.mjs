// Prose and inline code in the MDX the generator writes. MDX reads `<` and `{` in prose as JSX, so
// prose gets HTML entities; inline code is literal, so an entity there shows as typed. Both the
// escaping and the check that no entity reached a code span split text here, the way CommonMark
// pairs backticks, so the two can never disagree about where code starts and ends.

/**
 * The parts of a line of Markdown, in order: prose, and inline code spans with their backticks.
 * A run of backticks opens a span that closes on the next run of the same length, so a shorter
 * or longer run inside it is code. A run that never closes is prose. In prose a backslash escapes
 * the character after it, so an escaped backtick opens nothing; inside a span it is literal.
 * Joining the parts' text gives the input back.
 * @param {string} s
 * @returns {{ code: boolean, text: string }[]}
 */
export function splitCode(s) {
  const parts = [];
  let prose = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\\" && i + 1 < s.length) {
      prose += s.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (s[i] !== "`") {
      prose += s[i++];
      continue;
    }
    let end = i;
    while (s[end] === "`") end++;
    const close = closingRun(s, end, end - i);
    if (close < 0) {
      prose += s.slice(i, end);
      i = end;
      continue;
    }
    if (prose) parts.push({ code: false, text: prose });
    prose = "";
    parts.push({ code: true, text: s.slice(i, close) });
    i = close;
  }
  if (prose) parts.push({ code: false, text: prose });
  return parts;
}

/** The index just past the first run of exactly `length` backticks at or after `from`, or -1. */
function closingRun(s, from, length) {
  const runs = /`+/g;
  runs.lastIndex = from;
  for (let m = runs.exec(s); m; m = runs.exec(s)) if (m[0].length === length) return m.index + length;
  return -1;
}

const escProse = (s) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;")
    .replace(/\|/g, "\\|");

/**
 * Text that goes into prose or a table cell: no JSX, no expressions, no column breaks. Prose gets
 * entities; a code span keeps its text and only escapes a table's `|`.
 * @param {string} s
 */
export const esc = (s) =>
  splitCode(s)
    .map((p) => (p.code ? p.text.replace(/\|/g, "\\|") : escProse(p.text)))
    .join("");

const ENTITY = /&(?:lt|gt|amp|#\d+);/;

/**
 * The lines of an MDX page that hold an HTML entity inside inline code, where it would show as
 * typed. Fenced blocks are skipped: a fence closes only on a line of the same character, at least
 * as long as the one that opened it, with nothing after it.
 * @param {string} content
 * @returns {string[]}
 */
export function entitiesInCode(content) {
  const found = [];
  let open;
  for (const line of content.split("\n")) {
    const fence = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      if (fence && fence[1][0] === open[0] && fence[1].length >= open.length && fence[2].trim() === "")
        open = undefined;
      continue;
    }
    // A backtick fence's info string has no backtick; with one, the line is inline code.
    if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      open = fence[1];
      continue;
    }
    if (splitCode(line).some((p) => p.code && ENTITY.test(p.text))) found.push(line);
  }
  return found;
}
