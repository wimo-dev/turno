import { writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { inspect } from "node:util";
import type { ElementHandle, Locator, Page } from "patchright-core";
import type { KeptField } from "./capture-mask.js";
import type { ToolResult } from "./upstream.js";
import { tokenLike } from "./storage-mask.js";
import { MultiMatch } from "./multi-match.js";
import { STAND_IN, UrlMask, standIn } from "./url-mask.js";

/**
 * Keeps vault values out of everything the model reads. Once `browser_login` fills a
 * username, a password or a one-time code into a page, the host passes every tool result and
 * error of this server through `redact`, so the value never comes back: not in the page
 * snapshot (a filled textbox shows its value there), not in a network request body, a console
 * message or an evaluate result.
 *
 * Each value is matched character by character, and each character other than a letter or a
 * digit in any of the forms a page, a browser or a tool writes it in, mixed as they mix them:
 * as typed, percent-escaped in either case and encoded twice, `+` for a space, JSON and
 * `util.inspect` escapes (nested in a second JSON string too) and HTML entities. So a browser
 * that escapes only some characters of an address, or a server that escapes more than
 * `encodeURIComponent`, still shows the mark. A value longer than `MAX_PER_CHAR` (or with too many
 * such characters, `MAX_PATTERN_SOURCE`, or none of letters and digits), a masked cookie or
 * storage value and a sensitive field's value (the site chooses those) are matched in their
 * whole-value encodings only (`variantsOf`). Every value is also found in base64, inside a longer
 * encoded text too, as an `Authorization: Basic` header holds a password (`base64Of`): a last pass
 * over what the others left hides each run of base64 characters that holds one, whole
 * (`base64Pass`). What it cannot catch is a value the page or a script transforms some other way
 * (hashed, reversed, hex), or a screenshot; the host also refuses the tools that run arbitrary
 * script on a page that holds vault values (`guard`).
 */

/** Values shorter than this are not redacted: replacing "ab" everywhere would wreck the snapshot. */
const MIN_LENGTH = 4;

/**
 * Longest value matched character by character. A vault value is shorter; a longer one (a key,
 * a token) is matched in its whole-value encodings only.
 */
const MAX_PER_CHAR = 64;
/**
 * Largest per-character expression, in characters of source. Each character other than a letter
 * or a digit adds its forms (about 300 to 500 characters, `\\` and `'` the most); past about
 * 20,000 V8 no longer compiles the expression to native code and a text that almost matches the
 * value costs ten times more. Under this limit, against a text that is one run of a symbol and a
 * value made of as many of it as fit, the costliest measured were `%` and `$` at about 2 s per MB,
 * `=` and `\\` at about 1.2 s, and every other symbol at about 1 s or less. Only values the site
 * does not choose get a per-character expression.
 */
const MAX_PATTERN_SOURCE = 16_000;

interface Entry {
  label: string;
  /** What the value reads in a result: `[vault: <label>]` unless set. */
  mark?: string;
  /** The whole-value encodings (`variantsOf`), longest first. */
  variants: string[];
  /** For a name: each of `variants` as a whole word, in any case. */
  words?: RegExp[];
  /**
   * Every form of the value character by character (`patternOf`), for a value of at most
   * `MAX_PER_CHAR` characters that is not a masked one; global, so it is reset before each use.
   * Dropped, for the whole-value forms, if the engine fails on it.
   */
  pattern?: RegExp;
  /**
   * Letters and digits a match of `pattern` holds as they stand (`anchorOf`), lowercase for a
   * name: a text without them is skipped without running `pattern`.
   */
  anchor: string;
  /**
   * A name (a user name, a field that is not a secret): matched as a whole word in any case, so
   * "admin" hides "the admin team" and leaves "administrator" alone. False: matched anywhere,
   * as typed (a password, a key, a code).
   */
  word: boolean;
  /** When the value stops being redacted (one-time codes); undefined: for the life of the server. */
  until?: number;
  /** The value's base64 forms (`base64Of`). */
  base64: Base64Form[];
}

function htmlEscape(v: string): string {
  return v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Where a name starts: after the start of the text, a character that is not a letter or a digit,
 * or an escape that ends in one: a percent escape (`%2F`, and `%252F` encoded twice, as in
 * `?next=%2Fusers%2Fjsmith`), or a JSON or JavaScript escape (`\n`, `\u0022`). Without the
 * escapes, the name right after one would read as the end of a longer word and stay in clear.
 */
const WORD_START = String.raw`(?<=^|[^\p{L}\p{N}]|%(?:25)?[0-9A-Fa-f]{2}|\\[bfnrtv0]|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2})`;
/** Where a name ends: an escape after it starts with `%` or `\`, which this already takes. */
const WORD_END = String.raw`(?![\p{L}\p{N}])`;

function escapeRegExp(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The text with each UTF-16 code unit that lacks its pair replaced by U+FFFD. */
export function wellFormed(value: string): string {
  return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/** The forms a value takes in page text, request bodies and JSON. */
export function variantsOf(value: string): string[] {
  // A UTF-16 code unit without its pair has no percent form: encodeURIComponent throws on it, and
  // a browser, URLSearchParams and a text request body write U+FFFD in its place. The value with
  // U+FFFD is one of its forms, and the percent forms are built from it.
  const whole = wellFormed(value);
  const out = new Set([value, whole]);
  const uri = encodeURIComponent(whole);
  out.add(uri);
  out.add(uri.replace(/%20/g, "+"));
  // URLSearchParams also escapes these, which encodeURIComponent leaves.
  out.add(new URLSearchParams({ v: value }).toString().slice(2));
  // Some servers write percent escapes in lowercase; a URL inside another URL's parameter is encoded twice.
  out.add(uri.replace(/%[0-9A-F]{2}/g, (e) => e.toLowerCase()));
  out.add(encodeURIComponent(uri));
  out.add(JSON.stringify(value).slice(1, -1));
  // As util.inspect writes it inside quotes (a fatal error's properties, a thrown object or
  // string): a value holding ', " and ` together gets \' for each '.
  out.add(inspect(value).slice(1, -1));
  out.add(htmlEscape(value));
  return [...out].filter((v) => v.length >= MIN_LENGTH);
}

const ALNUM = /^[A-Za-z0-9]$/;

/** Hex digits that match in either case: `2F` reads `2[Ff]`. */
function hexOf(code: number, width: number): string {
  return code
    .toString(16)
    .toUpperCase()
    .padStart(width, "0")
    .replace(/[A-F]/g, (d) => `[${d}${d.toLowerCase()}]`);
}

/**
 * An ASCII character as it stands or percent-escaped (`%2F`, `%2f`, and `%252F` encoded twice).
 * A letter or a digit only as it stands: no encoder escapes one.
 */
function lit(ch: string): string {
  if (ALNUM.test(ch)) return ch;
  return `(?:%(?:25)?${hexOf(ch.charCodeAt(0), 2)}|${escapeRegExp(ch)})`;
}

const BS = lit("\\");

/**
 * A JSON or JavaScript escape (`\"`, `\u0027`): the backslash, then `tail`, once, or nested in a
 * second JSON string, where the backslash doubles and a `"` or `\\` after it takes one more.
 */
function escaped(tail: string, quoted = false): string {
  return `(?:${BS}${BS}${quoted ? BS : ""}|${BS})${tail}`;
}

const SHORT_ESCAPES: Record<string, string> = {
  '"': '"',
  "'": "'",
  "\\": "\\",
  "/": "/",
  "\n": "n",
  "\r": "r",
  "\t": "t",
  "\b": "b",
  "\f": "f",
  "\v": "v",
  "\0": "0",
};

const NAMED_ENTITIES: Record<string, string> = { "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" };

/** The forms a character other than a letter or a digit (a code point) takes, as a regular expression without groups. */
function charForms(c: string): string {
  const cp = c.codePointAt(0) ?? 0;
  const forms: string[] = [];
  // JSON's \uXXXX, as a surrogate pair above the BMP, and util.inspect's \xXX.
  const units = [...Array(c.length).keys()].map((i) => c.charCodeAt(i));
  forms.push(units.map((u) => escaped(`u${hexOf(u, 4)}`)).join(""));
  if (cp <= 0xff) forms.push(escaped(`x${hexOf(cp, 2)}`));
  const short = SHORT_ESCAPES[c];
  if (short !== undefined) forms.push(escaped(lit(short), short === '"' || short === "\\"));
  // HTML entities: decimal, hex and the named ones.
  forms.push(`${lit("&")}${lit("#")}0*${cp}${lit(";")}`);
  forms.push(`${lit("&")}${lit("#")}[Xx]0*${hexOf(cp, 1)}${lit(";")}`);
  const name = NAMED_ENTITIES[c];
  if (name) forms.push(`${lit("&")}${name.replace(/[a-z]/g, (l) => `[${l}${l.toUpperCase()}]`)}${lit(";")}`);
  if (cp < 0x80) {
    forms.push(lit(c));
    if (c === " ") forms.push(lit("+"));
  } else {
    // Percent escapes of its UTF-8 bytes, or as it stands.
    forms.push([...Buffer.from(c, "utf8")].map((b) => `%(?:25)?${hexOf(b, 2)}`).join(""));
    forms.push(escapeRegExp(c));
  }
  return forms.join("|");
}

/**
 * Every form of `value` as one global expression: first the whole-value encodings
 * (`variantsOf`), then the value character by character (`charForms`), so a text that mixes the
 * forms (a browser escapes a space and a quote in an address and leaves `{` and `!`) still
 * matches. Each character's forms are tried as an atomic group (a lookahead and a back-reference:
 * once one form matched, a later failure does not try the others), so the forms never multiply
 * however they overlap (`\\` and `\\\\`, `%` and `%25`). The search is linear in the text; where
 * the text almost matches the value, each position costs the length of that run times the forms
 * of each of its characters, which `MAX_PATTERN_SOURCE` bounds. The price is that a value
 * holding the escape of another character as typed (`%25`, `\\\\`, `&amp;`) matches only as typed
 * or whole-value encoded. A name is matched as a whole word, in any case. Undefined when the value
 * is only letters and digits (its whole-value forms are all there is) or the engine refuses it.
 */
function patternOf(value: string, variants: string[], word = false): RegExp | undefined {
  let groups = 0;
  const chars = [...value].map((c) => (ALNUM.test(c) ? c : `(?=(${charForms(c)}))(?:\\${++groups})`)).join("");
  if (!groups || chars.length > MAX_PATTERN_SOURCE) return undefined;
  const body = `(?:${[...variants.map(escapeRegExp), chars].join("|")})`;
  try {
    return new RegExp(word ? `${WORD_START}${body}${WORD_END}` : body, word ? "giu" : "gu");
  } catch {
    return undefined;
  }
}

/**
 * The longest run of ASCII letters and digits in `value`: a match holds it as it stands, since no
 * form escapes a letter or a digit. Empty when the value has none.
 */
function anchorOf(value: string, word: boolean): string {
  const runs = value.match(/[A-Za-z0-9]+/g) ?? [];
  const longest = runs.reduce((a, b) => (b.length > a.length ? b : a), "");
  return word ? longest.toLowerCase() : longest;
}

/**
 * One way a value reads inside base64 text: at one of the three places it can start in a 3-byte
 * group, in one alphabet. Base64 writes 6 bits per character, so the characters made of the
 * value's bits alone (`inner`) are the same wherever the value stands, and the character on each
 * side may hold some of its bits too, with bits of the text around it.
 */
interface Base64Form {
  /** The characters made of the value's bits only. */
  inner: string;
  /**
   * The URL-safe alphabet (`-` and `_` for `+` and `/`), or the standard one; undefined when
   * `inner` reads the same in both, and the characters around it may be of either.
   */
  url: boolean | undefined;
  /** How many low bits of the character before `inner` are the value's (0: that character is not), and those bits. */
  leadBits: number;
  lead: number;
  /** How many high bits of the character after `inner` are the value's (0: that character is not), and those bits. */
  trailBits: number;
  trail: number;
}

const BASE64_STANDARD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** Each character's 6 bits in the standard and in the URL-safe alphabet; -1 for any other. */
const SEXTETS = [new Int8Array(128).fill(-1), new Int8Array(128).fill(-1)] as const;
for (const [i, c] of [...BASE64_STANDARD].entries()) {
  SEXTETS[0][c.charCodeAt(0)] = i;
  SEXTETS[1][(i === 62 ? "-" : i === 63 ? "_" : c).charCodeAt(0)] = i;
}

/**
 * The 6 bits of the character at `at` of `text` in one alphabet, or in either when `url` is
 * undefined; -1 when it is not one of it, or there is none.
 */
function sextet(text: string, at: number, url: boolean | undefined): number {
  const code = text.charCodeAt(at);
  if (!(code < 128)) return -1;
  const v = url === true ? -1 : (SEXTETS[0][code] ?? -1);
  return v >= 0 || url === false ? v : (SEXTETS[1][code] ?? -1);
}

/**
 * The base64 forms of `value` (`Base64Form`), from its UTF-8 bytes and, for a value of Latin-1
 * characters only, from its Latin-1 bytes too (`btoa`); a form whose `inner` is shorter than
 * `MIN_LENGTH` is left out.
 */
function base64Of(value: string): Base64Form[] {
  const sources = [Buffer.from(value, "utf8")];
  const codes = [...value].map((c) => c.codePointAt(0) ?? 0);
  if (codes.some((c) => c >= 0x80) && codes.every((c) => c <= 0xff)) sources.push(Buffer.from(value, "latin1"));
  const out = new Map<string, Base64Form>();
  for (const bytes of sources)
    for (let at = 0; at < 3; at++) {
      // Character i holds bits 6i to 6i + 6 of the text; the value holds bits `start` to `end`.
      const start = 8 * at;
      const end = 8 * (at + bytes.length);
      const encoded = Buffer.concat([Buffer.alloc(at), bytes]).toString("base64");
      const first = Math.ceil(start / 6);
      const inner = encoded.slice(first, Math.floor(end / 6));
      if (inner.length < MIN_LENGTH) continue;
      const leadBits = start % 6 ? 6 - (start % 6) : 0;
      const trailBits = end % 6;
      const bits = (i: number) => sextet(encoded, i, false);
      const shape = {
        leadBits,
        lead: leadBits ? bits(first - 1) & ((1 << leadBits) - 1) : 0,
        trailBits,
        trail: trailBits ? bits(first + inner.length) >> (6 - trailBits) : 0,
      };
      // Letters and digits only: one form, whichever alphabet the text is in.
      for (const url of /[+/]/.test(inner) ? [false, true] : [undefined]) {
        const form = { inner: url ? inner.replace(/\+/g, "-").replace(/\//g, "_") : inner, url, ...shape };
        out.set(JSON.stringify(form), form);
      }
    }
  return [...out.values()];
}

/**
 * What a run of base64 reads when its value's mark would show a value (`base64Pass`): shorter than
 * `MIN_LENGTH`, so it holds none in any form.
 */
const SAFE_MARK = "[*]";

/** From this many entries on, a text is indexed once before their base64 forms are looked for in it. */
const BASE64_INDEX_FROM = 16;

/**
 * Whether a form's `inner` may be in `text`, for a long list of entries: the first time it is
 * asked, one pass over `text` marks every run of 4 base64 characters (either alphabet) in a
 * 2 MiB bitmap, so a form whose first 4 characters are nowhere in `text` costs one lookup instead
 * of a search of the whole text. A form whose first 4 characters are there is still searched for:
 * many values whose forms start alike, in a text that holds that start, cost a search each.
 */
function base64Index(text: string): (inner: string) => boolean {
  let seen: Uint8Array | undefined;
  return (inner) => {
    if (!seen) {
      seen = new Uint8Array(1 << 21);
      let q = 0;
      let run = 0;
      for (let i = 0; i < text.length; i++) {
        const v = sextet(text, i, undefined);
        if (v < 0) {
          run = 0;
          continue;
        }
        q = ((q << 6) | v) & 0xffffff;
        if (++run >= 4) seen[q >>> 3] = (seen[q >>> 3] ?? 0) | (1 << (q & 7));
      }
    }
    let q = 0;
    for (let i = 0; i < 4; i++) q = (q << 6) | sextet(inner, i, undefined);
    return ((seen[q >>> 3] ?? 0) & (1 << (q & 7))) !== 0;
  };
}

/** A run of base64 characters in a text: `start` to `end`, and the value found in it, if any. */
type Token = { start: number; end: number; e?: Entry };

/**
 * The runs of base64 characters (either alphabet) in `text`, each with up to two `=` of padding
 * after it, outside `skip` (sorted, apart): any other character ends a run. One pass.
 */
function tokensOf(text: string, skip: readonly [number, number][]): Token[] {
  const out: Token[] = [];
  let s = 0;
  for (let i = 0; i < text.length; ) {
    const range = skip[s];
    if (range && i >= range[0]) {
      i = Math.max(i, range[1]);
      s++;
      continue;
    }
    const stop = range ? range[0] : text.length;
    if (sextet(text, i, undefined) < 0) {
      i++;
      continue;
    }
    const start = i;
    while (i < stop && sextet(text, i, undefined) >= 0) i++;
    for (let pad = 0; pad < 2 && i < stop && text[i] === "="; pad++) i++;
    out.push({ start, end: i });
  }
  return out;
}

/**
 * Whether `text` holds the `inner` run of any base64 form of `entries`, so the runs are worth
 * reading at all; `may` filters first (`base64Index`) when given.
 */
function holdsInner(text: string, entries: readonly Entry[], may: ((inner: string) => boolean) | undefined): boolean {
  return entries.some((e) => e.base64.some((f) => (!may || may(f.inner)) && findFrom(text, f, 0) >= 0));
}

/** `base64Index` for a list long enough to be worth it, else undefined. */
function indexFor(text: string, entries: readonly Entry[]): ((inner: string) => boolean) | undefined {
  return entries.length >= BASE64_INDEX_FROM ? base64Index(text) : undefined;
}

/** Each form's `inner` border table (`nextAfter`), made the first time a place of it fails. */
const BORDERS = new WeakMap<Base64Form, Int32Array>();

/** For each prefix of `f.inner`, the length of the longest prefix that is also its end. */
function bordersOf(f: Base64Form): Int32Array {
  let out = BORDERS.get(f);
  if (out) return out;
  const p = f.inner;
  out = new Int32Array(p.length);
  for (let i = 1, k = 0; i < p.length; i++) {
    while (k > 0 && p.charCodeAt(i) !== p.charCodeAt(k)) k = out[k - 1] as number;
    if (p.charCodeAt(i) === p.charCodeAt(k)) k++;
    out[i] = k;
  }
  BORDERS.set(f, out);
  return out;
}

/** The first characters of a form's `inner` the native search looks for before a place is read one character at a time. */
const HEAD = 16;

/**
 * Where `f.inner` starts in `text` at `from` or after, or -1, with `state` characters of it
 * already matched just before `from`. Linear in the text whatever `inner` is: a native search
 * looks for its first `HEAD` characters only (at most `HEAD` reads per character), and from each
 * place found, the text is read once with the border table (Knuth-Morris-Pratt), never again from
 * a place where `inner` failed. An `inner` of at most `HEAD` characters is the native search alone.
 */
function findFrom(text: string, f: Base64Form, from: number, state = 0): number {
  const p = f.inner;
  const head = p.length > HEAD ? p.slice(0, HEAD) : p;
  if (!state && head === p) return text.indexOf(p, from);
  const borders = bordersOf(f);
  let q = state;
  for (let i = from; i < text.length; i++) {
    if (!q) {
      i = text.indexOf(head, i);
      if (i < 0 || head === p) return i;
    }
    const c = text.charCodeAt(i);
    while (q > 0 && p.charCodeAt(q) !== c) q = borders[q - 1] as number;
    if (p.charCodeAt(q) === c) q++;
    if (q === p.length) return i + 1 - q;
  }
  return -1;
}

/**
 * Where `f.inner` next starts in `text` after the place at `at`, where it starts too, or -1. The
 * characters of the place at `at` are not read again: the search goes on from the longest border
 * of `inner`, so a text of many overlapping places, each failing at an edge, is read once.
 */
function nextAfter(text: string, f: Base64Form, at: number): number {
  return findFrom(text, f, at + f.inner.length, bordersOf(f)[f.inner.length - 1] as number);
}

/**
 * Finds the runs of `tokens` that hold a base64 form of one of `entries` (tried in order, so the
 * first found names the run) and sets the value on each. A form's `inner` is found as a literal
 * string, and counts only inside one run and with the character before it and the one after it
 * holding the value's bits where the form says so. Each form reads the text once: a run once
 * named is skipped whole, and a place that fails goes on to the next without reading its
 * characters again (`nextAfter`).
 */
function findBase64(
  text: string,
  tokens: Token[],
  entries: readonly Entry[],
  may: ((inner: string) => boolean) | undefined,
): void {
  if (!tokens.length) return;
  for (const e of entries)
    for (const f of e.base64) {
      if (may && !may(f.inner)) continue;
      let ti = 0;
      for (let at = findFrom(text, f, 0); at >= 0; ) {
        while (ti < tokens.length && (tokens[ti] as Token).end <= at) ti++;
        const t = tokens[ti];
        const end = at + f.inner.length;
        if (t && t.start <= at && end <= t.end) {
          if (!t.e) {
            const before = f.leadBits ? (at > t.start ? sextet(text, at - 1, f.url) : -1) : 0;
            const after = f.trailBits ? (end < t.end ? sextet(text, end, f.url) : -1) : 0;
            if (
              before >= 0 &&
              after >= 0 &&
              (before & ((1 << f.leadBits) - 1)) === f.lead &&
              after >> (6 - f.trailBits) === f.trail
            )
              t.e = e;
          }
          if (t.e) {
            at = findFrom(text, f, t.end);
            continue;
          }
        }
        at = nextAfter(text, f, at);
      }
    }
}

/**
 * An entry for `value`; `perChar` false keeps it to the whole-value encodings: a value the site
 * chooses (a masked cookie or storage value, a field the page can fill), whose cost on a text
 * the site writes would otherwise be the site's to set.
 */
function entry(
  value: string,
  word: boolean,
  perChar: boolean,
  rest: { label: string; mark?: string; until?: number },
): Entry {
  // A value whose forms cannot be built is still masked as it stands, and the values after it
  // are added as usual: one bad value never stops a read or leaves the others in clear.
  let variants: string[];
  let pattern: RegExp | undefined;
  try {
    variants = variantsOf(value).sort((a, b) => b.length - a.length);
    // Without a letter or a digit there is no anchor, and the expression would run on every text.
    pattern =
      perChar && [...value].length <= MAX_PER_CHAR && /[A-Za-z0-9]/.test(value)
        ? patternOf(value, variants, word)
        : undefined;
  } catch {
    variants = [value];
    pattern = undefined;
  }
  return {
    ...rest,
    word,
    variants,
    ...(word ? { words: variants.map((v) => new RegExp(`${WORD_START}${escapeRegExp(v)}${WORD_END}`, "giu")) } : {}),
    ...(pattern ? { pattern } : {}),
    anchor: anchorOf(value, word),
    base64: base64Of(value),
  };
}

/**
 * Runs `use` on `e`'s per-character pattern. If the engine fails on it (a pattern too large for
 * its stack), the entry drops it and keeps its whole-value forms: the result is never an error,
 * and never one that quotes the pattern. Undefined when there is no pattern to use.
 */
function withPattern<T>(e: Entry, use: (pattern: RegExp) => T): T | undefined {
  if (!e.pattern) return undefined;
  try {
    e.pattern.lastIndex = 0;
    return use(e.pattern);
  } catch {
    delete e.pattern;
    return undefined;
  }
}

/** True when `e` matches in `text`. */
function matches(e: Entry, text: string, lower: () => string): boolean {
  if (e.pattern) {
    if (e.anchor && !(e.word ? lower() : text).includes(e.anchor)) return false;
    const hit = withPattern(e, (p) => p.test(text));
    if (hit !== undefined) return hit;
  }
  if (e.words)
    return e.words.some((w) => {
      w.lastIndex = 0;
      return w.test(text);
    });
  return e.variants.some((v) => text.includes(v));
}

/** `text` with every form of `e` replaced by `mark`. */
function replaceIn(e: Entry, text: string, mark: string): string {
  const done = withPattern(e, (p) => text.replace(p, () => mark));
  if (done !== undefined) return done;
  let out = text;
  for (const [i, v] of e.variants.entries()) {
    const w = e.words?.[i];
    if (w) out = out.replace(w, () => mark);
    else if (out.includes(v)) out = out.split(v).join(mark);
  }
  return out;
}

/** Most values read from sensitive fields kept at once; the oldest go first. */
const MAX_FIELD_VALUES = 256;
/** Most cookie, storage and URL strings masked at once (`storage-mask.ts`); the oldest go first. */
const MAX_MASKED_VALUES = 4096;
/**
 * Strings of the guard's latest read also kept masked on top of those (`maskLive`), however many
 * strings came after the read: the newest of the read. A text holds up to this many more strings,
 * so this is the only knob of what masking holds and costs: at 0 the same strings are masked as
 * with `addMasked` alone.
 */
const MAX_LIVE_VALUES = 512;

/**
 * Shortest text the one-pass search (`TURNO_BROWSER_REDACT_ONE_PASS`) reads when the values
 * changed since its last text: below it, building the search costs more than the searches it saves.
 */
const ONE_PASS_FROM = 16_384;
/**
 * Most UTF-16 code units of whole-value forms the one-pass search indexes: at most about 70 MB
 * kept, and about 150 MB while it builds. Past it (a few very long masked values), the text is
 * searched value by value, as with the setting off: the same result, without a search that could
 * take the memory.
 */
const ONE_PASS_BUDGET = 2_000_000;

/** The setting that turns the one-pass search of masked values on (off by default). */
export function onePassByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.TURNO_BROWSER_REDACT_ONE_PASS?.trim().toLowerCase();
  return v === "1" || v === "on" || v === "true" || v === "yes";
}

/** What `e`'s value reads in a result. */
function markOf(e: Entry): string {
  return e.mark ?? `[vault: ${e.label}]`;
}

/** A map that counts its changes, so what is built from its values knows when to build again. */
class CountedMap<K, V> extends Map<K, V> {
  version = 0;
  override set(key: K, value: V): this {
    this.version++;
    return super.set(key, value);
  }
  override delete(key: K): boolean {
    this.version++;
    return super.delete(key);
  }
  override clear(): void {
    this.version++;
    super.clear();
  }
}

export class Redactor {
  private readonly entries = new CountedMap<string, Entry>();
  private readonly fields = new Set<string>();
  /** The newest strings of the guard's latest read (`maskLive`), masked whatever came after it. */
  private live = new Set<string>();
  /** The masked strings in the order they came or came again, oldest first: the oldest go first. */
  private readonly stale = new Set<string>();
  /** Credentials in the query and fragment of URLs (`url-mask.ts`): masked in every text. */
  private readonly urls: UrlMask;

  /** How many strings of the latest read `maskLive` keeps: `MAX_LIVE_VALUES`. */
  private readonly maxLive: number;

  /** Shortest text the one-pass search reads on fresh values, and its budget; undefined: off. */
  private readonly onePass: { from: number; budget: number } | undefined;
  /**
   * The one-pass search over the masked values' whole-value forms, the values it holds, and the
   * `entries` version it is of; no `match` when the forms were over the budget.
   */
  private search: { version: number; match?: MultiMatch; values: Set<string> } | undefined;

  /**
   * @param options.markId a new URL mark's id (`url-mask.ts`); random unless a test sets it.
   * @param options.liveValues in place of `MAX_LIVE_VALUES`, for a test.
   * @param options.onePass search the masked values in one pass of a text (`onePassByEnv`): the
   *   same result, found without reading the text once per value; `from` and `budget` in place of
   *   `ONE_PASS_FROM` and `ONE_PASS_BUDGET`, for a test.
   */
  constructor(
    options: {
      markId?: () => string;
      liveValues?: number;
      onePass?: boolean | { from?: number; budget?: number };
    } = {},
  ) {
    this.maxLive = options.liveValues ?? MAX_LIVE_VALUES;
    const { onePass } = options;
    this.onePass = onePass
      ? {
          from: (onePass === true ? undefined : onePass.from) ?? ONE_PASS_FROM,
          budget: (onePass === true ? undefined : onePass.budget) ?? ONE_PASS_BUDGET,
        }
      : undefined;
    // A value the URL mask learns may hold a vault value's stand-in (`alice.<token>` read as
    // `<stand-in>.<token>`): each piece around the stand-ins that reads as a token is learned, so
    // it is hidden in the page's text too, where the stand-in never shows.
    this.urls = new UrlMask((value, mark, word) => {
      if (!value.includes("\u{E000}")) this.addMasked(value, mark, word);
      else for (const part of value.split(STAND_IN)) if (tokenLike(part)) this.addMasked(part, mark);
    }, options.markId);
  }

  /** Redact `value` from now on, shown as `[vault: <label>]`; `ttlMs` for a one-time code. */
  add(value: string, label: string, ttlMs?: number, now: number = Date.now()): void {
    if (value.length < MIN_LENGTH) return;
    this.fields.delete(value);
    this.unmask(value);
    this.entries.set(
      value,
      entry(value, false, true, { label, ...(ttlMs !== undefined ? { until: now + ttlMs } : {}) }),
    );
  }

  /**
   * Redact a value read from a page (a sensitive field it shows) from now on, shown as
   * `[vault: <label>]`, in its whole-value encodings only: the page can fill the field, so it
   * does not choose what a per-character search costs. A value already hidden keeps its entry.
   */
  addFromPage(value: string, label: string): void {
    this.addField(value, `[vault: ${label}]`);
  }

  /**
   * Redact a name from now on, shown as `[vault: <label>]`: a user name, or a vault field that is
   * not a secret. It is hidden where it stands as a whole word (not inside a longer word or
   * number), in any case, since a page writes a user name as it likes.
   */
  addName(value: string, label: string): void {
    if (value.trim().length < MIN_LENGTH) return;
    const known = this.entries.get(value);
    if (known && !known.word && !this.fields.has(value) && !this.isMasked(value)) return;
    this.fields.delete(value);
    this.unmask(value);
    this.entries.set(value, entry(value.trim(), true, true, { label }));
  }

  /**
   * Redact a value read from a sensitive field of a page, whoever typed it (the person, a page
   * script), shown as `mark`; `ttlMs` for a one-time code. A value the vault already hides
   * keeps its vault label. Whole-value encodings only, as `addFromPage`.
   */
  addField(value: string, mark: string, ttlMs?: number, now: number = Date.now()): void {
    if (value.length < MIN_LENGTH) return;
    const known = this.entries.get(value);
    if (known && !this.fields.has(value) && !this.isMasked(value)) return;
    this.unmask(value);
    this.fields.delete(value);
    this.fields.add(value);
    this.entries.set(
      value,
      entry(value, false, false, {
        label: "sensitive field",
        mark,
        ...(ttlMs !== undefined ? { until: now + ttlMs } : {}),
      }),
    );
    for (const old of this.fields) {
      if (this.fields.size <= MAX_FIELD_VALUES) break;
      this.fields.delete(old);
      this.entries.delete(old);
    }
  }

  /**
   * Mask a cookie or web storage value from now on, shown as `mark` (`storage-mask.ts`): a
   * session cookie read by any tool, `document.cookie` included. A value the vault or a
   * sensitive field already hides keeps its label. `word` hides it only where it stands as a
   * whole word: a plain value a URL held under a secret's name (`?password=sunshine`).
   */
  addMasked(value: string, mark: string, word = false): void {
    if (value.length < MIN_LENGTH) return;
    if (this.stale.has(value)) {
      // Seen again: it moves to the end, so the values still in the browser are the last to go.
      this.stale.delete(value);
      this.stale.add(value);
      return;
    }
    if (this.entries.has(value) && !this.live.has(value)) return;
    if (!this.entries.has(value)) this.entries.set(value, entry(value, word, false, { label: "masked value", mark }));
    this.stale.add(value);
    for (const old of this.stale) {
      if (this.stale.size <= MAX_MASKED_VALUES) break;
      this.stale.delete(old);
      if (!this.live.has(old)) this.entries.delete(old);
    }
  }

  /**
   * `addMasked` for each of `values` in turn (one read of the browser, oldest first), without the
   * work for strings that would be dropped before the end: only the last 4,096 distinct ones that
   * can be masked are added, each where it last came.
   */
  maskStream(values: readonly string[], mark: string): void {
    const tail: string[] = [];
    const seen = new Set<string>();
    for (let i = values.length - 1; i >= 0 && tail.length < MAX_MASKED_VALUES; i--) {
      const value = values[i] ?? "";
      if (seen.has(value)) continue;
      seen.add(value);
      if (value.length < MIN_LENGTH || (this.entries.has(value) && !this.isMasked(value))) continue;
      tail.push(value);
    }
    for (let i = tail.length - 1; i >= 0; i--) this.addMasked(tail[i] ?? "", mark);
  }

  /**
   * Keep the newest `MAX_LIVE_VALUES` distinct strings of one read of the browser
   * (`storage-guard.ts`, oldest first) masked until the next read, whatever is masked after it.
   * They are masked on top of the strings `addMasked` keeps, so the read keeps them even when
   * later strings push them out there. A string another kind of entry holds (a vault value, a
   * sensitive field) keeps that entry. A read that failed in part passes, as its oldest strings,
   * what that half found the last time it succeeded (the guard does).
   */
  maskLive(values: readonly string[], mark: string): void {
    const live = new Set<string>();
    for (let i = values.length - 1; i >= 0 && live.size < this.maxLive; i--) {
      const value = values[i] ?? "";
      if (live.has(value) || value.length < MIN_LENGTH) continue;
      if (this.entries.has(value) && !this.isMasked(value)) continue;
      if (!this.entries.has(value))
        this.entries.set(value, entry(value, false, false, { label: "masked value", mark }));
      live.add(value);
    }
    for (const value of this.live) if (!live.has(value) && !this.stale.has(value)) this.entries.delete(value);
    this.live = live;
  }

  /** Whether `value` is masked as a cookie, storage or URL value. */
  private isMasked(value: string): boolean {
    return this.stale.has(value) || this.live.has(value);
  }

  /** `value` is no longer a masked value (another kind of entry takes it, or it expired). */
  private unmask(value: string): void {
    this.live.delete(value);
    this.stale.delete(value);
  }

  /** True when there is something to redact. */
  get active(): boolean {
    return this.entries.size > 0;
  }

  /** True when `text` holds a value this redactor hides, in any of its forms. */
  covers(text: string, now: number = Date.now()): boolean {
    return this.labelsIn(text, () => true, now).length > 0;
  }

  /**
   * The labels of the values found in `text` whose label passes `which` (a recorder looks for
   * passwords and one-time codes in a trace before it keeps it).
   */
  labelsIn(text: string, which: (label: string) => boolean, now: number = Date.now()): string[] {
    const found = new Set<string>();
    let low: string | undefined;
    const lower = () => (low ??= text.toLowerCase());
    for (const e of this.entries.values()) {
      if ((e.until !== undefined && now > e.until) || !which(e.label)) continue;
      if (matches(e, text, lower)) found.add(e.label);
    }
    // The longest value first, as `base64Pass` names a run.
    const rest = [...this.entries]
      .filter(([, e]) => !found.has(e.label) && (e.until === undefined || now <= e.until) && which(e.label))
      .sort((x, y) => y[0].length - x[0].length)
      .map(([, e]) => e);
    const may = indexFor(text, rest);
    if (holdsInner(text, rest, may)) {
      const tokens = tokensOf(text, this.urlMarkSpans(text));
      findBase64(text, tokens, rest, may);
      for (const t of tokens) if (t.e) found.add(t.e.label);
    }
    return [...found];
  }

  /**
   * A URL the agent passes to a call, with the URL credentials it was shown masked put back.
   * Throws for a mark this server never gave or a value shown on another site.
   */
  restoreUrl(url: string): string {
    return this.urls.restore(url);
  }

  /**
   * `text` as `text` redacts it, except that a URL's path segment masked only by its shape
   * (`UrlMask.withoutPathShapes`) is kept as it is: what a recorded flow saves.
   */
  flowText(text: string, now: number = Date.now()): string {
    return this.urls.withoutPathShapes(() => this.text(text, now));
  }

  text(text: string, now: number = Date.now()): string {
    return this.base64Pass(this.forms(text, now));
  }

  /**
   * Where `text` holds a URL value's mark (`url-mask.ts`) that the URL mask gave: the only marks the
   * base64 search skips, as their ids are random and `restoreUrl` must find them as given. Every
   * other mark, and text that only looks like a URL value's mark, is read like any other text: a
   * mark this redactor wrote and the same text received from a page are read alike.
   */
  private urlMarkSpans(text: string): [number, number][] {
    const out: [number, number][] = [];
    for (const m of text.matchAll(/\[masked:([\w-]+)\]|%5Bmasked%3A([\w-]+)%5D/gi))
      if (this.urls.gave(`[masked:${m[1] ?? m[2]}]`)) out.push([m.index, m.index + m[0].length]);
    return out;
  }

  /**
   * `text`, which every other form has been hidden in, with each run of base64 characters that
   * holds a base64 form of a value replaced whole by the value's mark (`SAFE_MARK` when that mark
   * shows a value, in any form): the run's other bytes, its padding and its length go with it.
   * Each mark is checked on its own, not with the text next to it: a value that only forms where a
   * mark meets its neighbors is not hidden (in SECURITY.md). A text without such a run comes out as
   * it went in.
   */
  private base64Pass(text: string): string {
    if (!text || !this.entries.size) return text;
    const all = [...this.entries.values()];
    const may = indexFor(text, all);
    if (!holdsInner(text, all, may)) return text;
    const tokens = tokensOf(text, this.urlMarkSpans(text));
    // The longest value first, so a run that holds two values reads as the longer one.
    const longest = [...this.entries].sort((a, b) => b[0].length - a[0].length).map(([, e]) => e);
    findBase64(text, tokens, longest, may);
    // A mark that shows a value itself (a label that is a masked value, or holds a value's base64)
    // is written as `SAFE_MARK` instead; checked all at once first, as almost every mark is clean.
    const marks = new Map<string, string>();
    for (const t of tokens) if (t.e) marks.set(t.e.mark ?? `[vault: ${t.e.label}]`, "");
    const clean = !this.reveals([...marks.keys()].join("\n"));
    for (const mark of marks.keys()) marks.set(mark, clean || !this.reveals(mark) ? mark : SAFE_MARK);
    const parts: string[] = [];
    let cursor = 0;
    for (const t of tokens) {
      if (!t.e) continue;
      parts.push(text.slice(cursor, t.start), marks.get(t.e.mark ?? `[vault: ${t.e.label}]`) as string);
      cursor = t.end;
    }
    if (!parts.length) return text;
    parts.push(text.slice(cursor));
    return parts.join("");
  }

  /** Whether `text` holds a value in any form, base64 included; only a URL mark the URL mask gave is skipped. */
  private reveals(text: string): boolean {
    if (this.shows(text)) return true;
    const all = [...this.entries.values()];
    if (!holdsInner(text, all, undefined)) return false;
    const tokens = tokensOf(text, this.urlMarkSpans(text));
    findBase64(text, tokens, all, undefined);
    return tokens.some((t) => t.e);
  }

  /** Whether `text` holds a value in one of its forms other than base64 (`matches`). */
  private shows(text: string): boolean {
    let low: string | undefined;
    for (const e of this.entries.values()) if (matches(e, text, () => (low ??= text.toLowerCase()))) return true;
    return false;
  }

  /** `text` with every form of every value but its base64 ones hidden. */
  private forms(text: string, now: number): string {
    if (!text) return text;
    // The vault's own values first, so one inside a URL reads as the vault value it is.
    const first: [string, Entry][] = [];
    for (const [value, e] of this.entries) {
      if (e.until !== undefined && now > e.until) {
        this.entries.delete(value);
        this.fields.delete(value);
        this.unmask(value);
        continue;
      }
      if (!this.isMasked(value)) first.push([value, e]);
    }
    // Longest first, so a value inside another value is handled by the longer one.
    const replace = (from: string, list: [string, Entry][], mark: (e: Entry) => string) => {
      let out = from;
      let low: string | undefined;
      for (const [, e] of list.sort((x, y) => y[0].length - x[0].length)) {
        if (!matches(e, out, () => (low ??= out.toLowerCase()))) continue;
        out = replaceIn(e, out, mark(e));
        low = undefined;
      }
      return out;
    };
    // A vault mark has a space in it (`[vault: <label>]`), and a URL ends at a space: the vault
    // values first take a stand-in without one, which the URL mask reads as already hidden and not
    // random, so the rest of a URL around one is still read; the marks go in after. A page that
    // writes a stand-in itself only gets a mark's label in its place, never a value.
    const marks = [...new Set(first.map(([, e]) => markOf(e)))];
    let out = this.urls.text(first.length ? replace(text, first, (e) => standIn(marks.indexOf(markOf(e)))) : text);
    for (const [i, mark] of marks.entries()) out = out.split(standIn(i)).join(mark);
    // Cookie, storage and URL values after the URLs: a URL that holds one is masked as a URL, so
    // its mark learns the URL's site; only what is left outside URLs takes the plain mark. Listed
    // once the URLs are read, so a value a URL of this very text taught is hidden in the rest of it.
    // A value hidden as a whole word only outside URLs: inside one the URL mask hides it by its
    // place, and the same word in a later URL's names or path (`?api_key=...`, `/admin/`) is not it.
    const later: [string, Entry][] = [];
    const words: [string, Entry][] = [];
    // `stale` first: most of the strings `live` holds are there too, and are listed once.
    for (const set of [this.stale, this.live])
      for (const value of set) {
        if (set === this.live && this.stale.has(value)) continue;
        const e = this.entries.get(value);
        if (e) (e.word ? words : later).push([value, e]);
      }
    if (later.length) out = replace(out, this.couldMatch(out, later), markOf);
    if (!words.length) return out;
    let low: string | undefined;
    const found = words.filter(([, e]) => matches(e, out, () => (low ??= out.toLowerCase())));
    return found.length ? this.urls.outside(out, (prose) => replace(prose, found, markOf)) : out;
  }

  /**
   * The entries of `later` that can match at their turn in `text`'s replace, in their order; all
   * of them unless the one-pass search is on (and worth building for `text`). The replace hides
   * each in turn, longest first, in the text the earlier ones left, so a value can match there
   * only if it is in `text` or crosses a mark put in before it. A mark starts and ends with one of
   * a few characters (`[` and `]`), and any run of marks in the text starts with one and ends
   * with one, so a value that crosses a mark holds one of those characters or lies inside a single
   * mark. Every other entry (only whole-value forms, none of them in `text`) cannot match, and its
   * search is skipped: the result is the same, without a walk of `text` per value. An entry the
   * search does not hold (it came after the search was built) is always kept.
   */
  private couldMatch(text: string, later: [string, Entry][]): [string, Entry][] {
    const options = this.onePass;
    if (!options) return later;
    let search = this.search;
    if (search?.version !== this.entries.version) {
      if (text.length < options.from) return later;
      search = this.buildSearch(options.budget);
      this.search = search;
    }
    const { match, values } = search;
    if (!match) return later;
    const found = match.find(text);
    const marks = [...new Set(later.map(([, e]) => markOf(e)))];
    const edges = [...new Set(marks.flatMap((m) => [m.charAt(0), m.charAt(m.length - 1)]))];
    // Marks joined: one that crosses from a mark into the next holds the next one's first character.
    const inMarks = match.find(marks.join(""));
    const crosses = (v: string) => edges.some((c) => v.includes(c)) || inMarks.has(v);
    return later.filter(
      ([value, e]) => e.pattern || e.words || !values.has(value) || e.variants.some((v) => found.has(v) || crosses(v)),
    );
  }

  /**
   * The one-pass search over the whole-value forms of the masked values (those `text` may skip),
   * without a matcher when they hold more than `budget` code units.
   */
  private buildSearch(budget: number): { version: number; match?: MultiMatch; values: Set<string> } {
    const version = this.entries.version;
    const values = new Set<string>();
    const needles = new Set<string>();
    let units = 0;
    for (const set of [this.stale, this.live])
      for (const value of set) {
        const e = this.entries.get(value);
        if (!e || e.word || values.has(value)) continue;
        values.add(value);
        for (const v of e.variants) {
          if (needles.has(v)) continue;
          needles.add(v);
          units += v.length;
          if (units > budget) return { version, values };
        }
      }
    return { version, match: new MultiMatch([...needles]), values };
  }

  /** A tool result with every text part (and any string in structured content) redacted. */
  result(result: ToolResult, now: number = Date.now()): ToolResult {
    const content = result.content.map((part) =>
      part.type === "text" ? { ...part, text: this.text((part as { text: string }).text, now) } : part,
    );
    const out: ToolResult = { ...result, content };
    if (result.structuredContent !== undefined) {
      try {
        out.structuredContent = JSON.parse(this.text(JSON.stringify(result.structuredContent), now)) as unknown;
      } catch {
        delete out.structuredContent; // redaction broke the JSON: drop it rather than leak
      }
    }
    return out;
  }
}

/**
 * Tools that run arbitrary script in a page, refused on a page that holds vault values: the stock
 * ones and turno's `browser_evaluate_page`.
 */
export const SCRIPT_TOOLS: ReadonlySet<string> = new Set([
  "browser_evaluate",
  "browser_run_code_unsafe",
  "browser_evaluate_page",
]);

/**
 * The pages `browser_login` filled, while they show a filled document. A same-document navigation
 * (an in-page anchor, the history API) keeps the page held: the filled field is still there.
 * Another document (a submitted form, a new URL) releases it, and a filled document that comes
 * back (from the back/forward cache) holds it again. A filled document empties the fields that
 * were filled as it is hidden or unloaded, so neither that cache nor the browser's restore of a
 * form's fields brings a value back.
 * While a page is held, the host refuses `SCRIPT_TOOLS` on it, and on any page whose frames share
 * a security origin with one of its frames: reading a password field's value back through a
 * script is one line, and a script can encode it past any redaction.
 */
export class VaultGuard {
  private readonly pages = new Set<Page>();
  /**
   * Every page that was ever held, with the marks of its filled documents. `heldOnce` reads it (capture
   * withholds what such a tab sends), so a page leaves it only when it closes, never when it is released.
   */
  private readonly watched = new Map<Page, { tag(): void; check(): void }>();
  /**
   * The fields `markFields` was given for each page, with the nodes their fills went into
   * (`keepNodes`), until its hold ends (`keptFields`).
   */
  private readonly kept = new WeakMap<Page, { locator: Locator; nodes: ElementHandle[] }[]>();
  /** Held pages whose document's mark could not be read: read again at the next `settled`. */
  private readonly unsure = new Set<Page>();
  /** The check of each watched page's last navigation, until it is done. */
  private readonly checks = new Map<Page, Promise<void>>();
  /** Told of each page as it is held (`mark`), before anything else happens to it. */
  onMark: ((page: Page) => void) | undefined;

  /**
   * Holds `page` from now on. In each of its frames, the password-like fields there now (open
   * shadow roots included) count as filled, and the fields `markFields` names are added to them.
   */
  mark(page: Page): void {
    this.onMark?.(page);
    this.pages.add(page);
    let watch = this.watched.get(page);
    if (!watch) {
      watch = this.watch(page);
      this.watched.set(page, watch);
    }
    watch.tag();
    for (const frame of page.frames()) {
      void Promise.resolve()
        .then(() => frame.evaluate(armClearOnCache, undefined, { isolatedContext: true }))
        .catch(() => undefined);
    }
    // Read now, while the page is idle: a busy page later answers slowly.
    for (const frame of page.frames()) void filledOrigin(frame).catch(() => undefined);
  }

  /**
   * The fields about to be filled on a held page: each is emptied when its document goes into
   * the back/forward cache, whatever its type is by then (a show-password toggle makes it text)
   * and wherever it is (a frame, an open shadow root, outside any form). A field that cannot be
   * marked is not filled anyway: filling it fails on the same element. The fields are kept for
   * `page` until its hold ends, so its screenshots cover them where they are drawn (`keptFields`).
   */
  async markFields(page: Page, fields: Iterable<Locator>): Promise<void> {
    const list = [...fields];
    this.kept.set(page, [...(this.kept.get(page) ?? []), ...list.map((locator) => ({ locator, nodes: [] }))]);
    await Promise.all(
      list.map((field) =>
        Promise.resolve()
          .then(() => field.evaluate(armClearOnCache, SAVED_AUTOCOMPLETE, { timeout: 2_000, isolatedContext: true }))
          .catch(() => undefined),
      ),
    );
  }

  /**
   * Watches the main frame of a page that was held: each document filled while it was held gets
   * a mark in its isolated world, which survives a same-document navigation and the back/forward
   * cache. After a navigation the page is held exactly when the document it shows carries one of
   * those marks, or when the mark cannot be read (it may be a filled document that is slow).
   */
  private watch(page: Page): { tag(): void; check(): void } {
    const main = page.mainFrame();
    const tokens = new Set<string>();
    let tagging: Promise<unknown> = Promise.resolve();
    const tag = () => {
      const token = `${Date.now()}-${Math.random()}`;
      tagging = Promise.all([
        tagging,
        Promise.resolve()
          .then(() =>
            main.evaluate(
              (t: string) => {
                (globalThis as Record<string, unknown>).__turnoVaultHeld = t;
              },
              token,
              { isolatedContext: true },
            ),
          )
          .then(
            () => tokens.add(token),
            () => undefined,
          ),
      ]);
    };
    const shown = async (): Promise<"held" | "free" | "unsure"> => {
      await tagging;
      if (!tokens.size || page.isClosed()) return "free";
      const seen = await withinMs(
        main.evaluate(() => (globalThis as Record<string, unknown>).__turnoVaultHeld, undefined, {
          isolatedContext: true,
        }),
        ORIGIN_READ_MS,
      ).catch(() => null);
      if (seen === null) return "unsure";
      return typeof seen === "string" && tokens.has(seen) ? "held" : "free";
    };
    const check = () => {
      const done = shown().then((state) => {
        if (state === "free") {
          this.pages.delete(page);
          this.release(page);
        } else this.pages.add(page);
        if (state === "unsure") this.unsure.add(page);
        else this.unsure.delete(page);
      });
      this.checks.set(page, done);
    };
    const onNavigated = (frame: OriginFrame) => {
      // Any frame of the page that navigated may hold another origin now.
      filledOrigins.delete(frame);
      if (frame === main) check();
    };
    page.on("framenavigated", onNavigated);
    page.once("close", () => {
      page.off("framenavigated", onNavigated);
      this.pages.delete(page);
      this.release(page);
      this.watched.delete(page);
      this.checks.delete(page);
      this.unsure.delete(page);
    });
    return { tag, check };
  }

  holds(page: Page | undefined): boolean {
    return !!page && this.pages.has(page);
  }

  /**
   * The nodes the fill of `field` (a locator `markFields` was given) went into on `page`, kept
   * with it until the hold ends, then disposed of: the page may change what the field's selector
   * finds (a show-password toggle makes the input text), not which node holds the value.
   */
  keepNodes(page: Page, field: Locator, nodes: readonly ElementHandle[]): void {
    const fields = this.kept.get(page) ?? [];
    const known = [...fields].reverse().find((f) => f.locator === field);
    if (known) known.nodes.push(...nodes);
    else this.kept.set(page, [...fields, { locator: field, nodes: [...nodes] }]);
  }

  /** The fields `browser_login` filled on `page` in its current hold, with their nodes; none once it ends. */
  keptFields(page: Page): readonly KeptField[] {
    return this.kept.get(page) ?? [];
  }

  /** Ends what `page` keeps of its fills: the fields are forgotten and their nodes disposed of. */
  private release(page: Page): void {
    const fields = this.kept.get(page);
    this.kept.delete(page);
    // Not awaited: a disposal that hangs on a page that stopped answering holds up nothing.
    if (fields) void Promise.allSettled(fields.flatMap((f) => f.nodes.map((node) => node.dispose())));
  }

  /** Whether `page` was held since it opened, released by another document or not. */
  heldOnce(page: Page): boolean {
    return this.watched.has(page);
  }

  /** Whether some open page is held now, in any browser context. */
  holdsAny(): boolean {
    return [...this.pages].some((page) => !page.isClosed());
  }

  /**
   * Whether a script on `page` may reach filled values now, answered at once from what is known
   * without reading the page (a dialog's message is decided as the dialog opens): `page` holds
   * them, or another page of its browser context does and is `page`'s popup or opener (at any
   * depth), or one of `page`'s frames can reach a frame of the held page (`reaches`). A frame with
   * no origin of its own in its URL (about:blank, srcdoc) counts with the origin read for it
   * (`observe`), and counts as reaching while that origin is not known. A page of another origin
   * and site with none of these keeps its dialogs' messages.
   */
  heldNear(page: Page, openerOf: (page: Page) => Page | undefined): boolean {
    if (this.holds(page) || this.unconfirmed(page)) return true;
    const held = [...this.pages].filter((h) => h !== page && !h.isClosed() && h.context() === page.context());
    if (!held.length) return false;
    const chain = (from: Page): Page[] => {
      const out: Page[] = [];
      for (let p = openerOf(from); p && !out.includes(p); p = openerOf(p)) out.push(p);
      return out;
    };
    const above = chain(page);
    if (held.some((h) => above.includes(h) || chain(h).includes(page))) return true;
    // A held frame whose reach is not read yet counts with its site too.
    const filled = held.flatMap((h) =>
      h.frames().map((f) => {
        const read = filledOrigins.get(f);
        if (read) return read;
        const origin = urlOrigin(f.url());
        return origin ? { origin, site: scopeSiteKey(origin) } : undefined;
      }),
    );
    return page.frames().some((f) => {
      const origin = urlOrigin(f.url()) ?? blankOrigins.get(f);
      if (origin === undefined) return true;
      return reaches(origin, filled);
    });
  }

  /**
   * Reads the security origin of each frame of `page` with no origin of its own in its URL
   * (about:blank, srcdoc) as it attaches or navigates, so `heldNear` can tell, at once, whether
   * it can reach a filled page. Until it is read, such a frame counts as reaching one; a frame that
   * opens a dialog at once is read when the dialog is answered.
   */
  observe(page: Page): void {
    const read = (frame: OriginFrame) => {
      blankOrigins.delete(frame);
      const generation = (blankReads.get(frame) ?? 0) + 1;
      blankReads.set(frame, generation);
      if (urlOrigin(frame.url()) !== undefined) return;
      // No time limit: this read blocks no call, and a frame whose dialog is open answers it once
      // the dialog is answered. Only the read of the frame's current document counts.
      void Promise.resolve()
        .then(() => frame.evaluate(() => self.origin, undefined, { isolatedContext: true }))
        .then(
          (origin) => {
            if (typeof origin === "string" && blankReads.get(frame) === generation) blankOrigins.set(frame, origin);
          },
          () => undefined,
        );
    };
    for (const frame of page.frames()) read(frame);
    page.on("frameattached", read);
    page.on("framenavigated", read);
  }

  /** The origin a blank or srcdoc frame of an observed page reported last (`observe`), when known. */
  blankOrigin(frame: OriginFrame): string | undefined {
    return blankOrigins.get(frame);
  }

  /** Whether `page` is held only because its document's mark could not be read (a busy page). */
  unconfirmed(page: Page | undefined): boolean {
    return !!page && this.unsure.has(page);
  }

  /**
   * Waits until the checks of the watched pages' last navigations are done, so `holds` is
   * current. A page whose mark could not be read is read again first.
   */
  async settled(): Promise<void> {
    await Promise.all(this.checks.values());
    if (!this.unsure.size) return;
    for (const page of this.unsure) this.watched.get(page)?.check();
    await Promise.all(this.checks.values());
  }

  /**
   * `same` when another page of the same browser holds a fill and one of `page`'s frames can
   * reach one of the held page's frames (`reaches`: the same security origin, or the same site
   * unless the held frame reports origin isolation): a script there can reach the
   * filled frame (`window.opener`, a named window, `parent`) and read the field. The origin is the
   * document's own (`self.origin`, read in the isolated world), so an about:blank popup counts
   * with its opener's origin. `page`'s frames are read on every call (a frame can change its
   * origin without changing its URL: a sandbox lifted and the frame reloaded); the held page's
   * are kept until that frame navigates. `unreadable` when an origin it needs cannot be read;
   * undefined otherwise.
   */
  async holdsNearby(page: Page | undefined): Promise<"same" | "unreadable" | undefined> {
    if (!page) return undefined;
    const held = [...this.pages].filter((h) => h !== page && !h.isClosed() && h.context() === page.context());
    if (!held.length) return undefined;
    const [heldReach, origins] = await Promise.all([
      Promise.all(held.flatMap((h) => h.frames().map(filledOrigin))),
      Promise.all(page.frames().map(securityOrigin)),
    ]);
    if (origins.some((o) => o !== undefined && reaches(o, heldReach))) return "same";
    if (heldReach.includes(undefined) || origins.includes(undefined)) return "unreadable";
    return undefined;
  }
}

/**
 * The attribute that keeps a marked field's own `autocomplete` once marking turns it off, so the
 * login selectors that read an autocomplete still find the field (`LOGIN_SELECTORS`).
 */
export const SAVED_AUTOCOMPLETE = "data-saved-autocomplete";

/**
 * Runs in the isolated world of a filled document (on an element: that field; on none: the
 * frame). Keeps the filled fields: the given one, and the password-like fields there now (a
 * password, or an `autocomplete` of a password or a one-time code), open shadow roots included.
 * Once per document, a capture listener for `pagehide` empties them when the document is hidden
 * (into the back/forward cache) or unloaded (whose fields the browser would otherwise restore on
 * going back), whatever their type is by then, along with the password-like fields found at that
 * moment. A form sent is already serialized by then. Only those: a checkbox, a radio or a hidden
 * field keeps its value.
 */
function armClearOnCache(field?: Element, savedAs?: string): void {
  type Store = { filled: Set<Element> };
  const global = globalThis as Record<string, unknown>;
  const passwordLike = (el: Element): boolean => {
    if (el.tagName !== "INPUT") return false;
    const input = el as HTMLInputElement;
    return input.type === "password" || /\b(current-password|new-password|one-time-code)\b/.test(input.autocomplete);
  };
  const found = (): Element[] => {
    const out: Element[] = [];
    const walk = (root: Document | ShadowRoot) => {
      for (const el of root.querySelectorAll("*")) {
        if (passwordLike(el)) out.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return out;
  };
  let store = global.__turnoVaultFilled as Store | undefined;
  if (!store) {
    const made: Store = { filled: new Set() };
    store = made;
    global.__turnoVaultFilled = made;
    addEventListener(
      "pagehide",
      () => {
        for (const el of new Set([...made.filled, ...found()])) {
          if ("value" in el) (el as HTMLInputElement).value = "";
        }
      },
      { capture: true },
    );
  }
  for (const el of found()) store.filled.add(el);
  if (field) {
    store.filled.add(field);
    // Partial hardening, for when the emptying above never runs (a listener of the page's that
    // stops the event first): the browser does not restore a field whose autocomplete is off into
    // the document it loads on going back. A password is never restored, and keeps its own value.
    // Its own autocomplete is kept first (`SAVED_AUTOCOMPLETE`), once: a field marked again keeps it.
    if (field.tagName === "INPUT" && (field as HTMLInputElement).type !== "password") {
      const own = field.getAttribute("autocomplete");
      if (savedAs && own !== null && !field.hasAttribute(savedAs)) field.setAttribute(savedAs, own);
      field.setAttribute("autocomplete", "off");
    }
  }
}

/** How long reading a frame's origin may take; past it the origin counts as unreadable. */
const ORIGIN_READ_MS = 1000;

/**
 * The origin a frame's URL gives, for a document whose security origin is its URL's (http:,
 * https:, blob:); undefined for one whose origin is not in its URL (about:blank and srcdoc take
 * another document's, data: and others are opaque).
 */
function urlOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!["http:", "https:", "blob:"].includes(parsed.protocol)) return undefined;
    return parsed.origin === "null" ? undefined : parsed.origin;
  } catch {
    return undefined;
  }
}

type OriginFrame = ReturnType<Page["frames"]>[number];

/**
 * What a filled frame's document can be reached from: its security origin and, unless it reports
 * origin isolation (`originAgentCluster` true; a site opts out with `Origin-Agent-Cluster: ?0`,
 * and then `document.domain` can relax the check), every page of its site.
 */
interface Reach {
  origin: string;
  site?: string | undefined;
}

/** What filled pages' frames can be reached from, kept until the frame navigates (`VaultGuard.mark`). */
const filledOrigins = new WeakMap<OriginFrame, Reach>();

/** The security origins of frames with no origin of their own in their URL (`VaultGuard.observe`). */
const blankOrigins = new WeakMap<OriginFrame, string>();

/** How many documents each observed frame has had: a read counts only for the latest. */
const blankReads = new WeakMap<OriginFrame, number>();

/** A filled page's frame's reach: read once, then kept until the frame navigates. */
async function filledOrigin(frame: OriginFrame): Promise<Reach | undefined> {
  const known = filledOrigins.get(frame);
  if (known !== undefined) return known;
  if (frame.isDetached()) return { origin: "null" };
  const read = await withinMs(
    frame.evaluate(() => [self.origin, self.originAgentCluster] as const, undefined, { isolatedContext: true }),
    ORIGIN_READ_MS,
  ).catch(() => undefined);
  if (!read || typeof read[0] !== "string") return undefined;
  const [origin, isolated] = read;
  // Only a frame that reports origin isolation is judged by origin: a browser that does not
  // report it (the property is missing in Firefox, which allows `document.domain`) counts by site.
  const reach = { origin, ...(isolated !== true ? { site: scopeSiteKey(origin) } : {}) };
  filledOrigins.set(frame, reach);
  return reach;
}

/** Whether a frame of security origin `origin` can reach one of the `filled` frames. */
function reaches(origin: string, filled: readonly (Reach | undefined)[]): boolean {
  if (origin === "null") return false;
  const site = scopeSiteKey(origin);
  return filled.some((f) => !!f && f.origin !== "null" && (f.origin === origin || (!!f.site && f.site === site)));
}

/**
 * Special-use and private names (RFC 6761, RFC 8375, ICANN's reserved names): under these a page
 * can relax `document.domain` up to the name itself.
 */
const LOCAL_NAMES = new Set([
  "localhost",
  "test",
  "invalid",
  "example",
  "local",
  "internal",
  "lan",
  "home",
  "corp",
  "intranet",
  "private",
  "arpa",
]);

/**
 * The site of an origin as `document.domain` sees it (the port does not count): the scheme and
 * the host's last two labels, or the last one under a special-use name. Without a public suffix
 * list this is wider than a registrable domain, never narrower (every site under `co.uk` shares
 * one), so it counts more pages as the same site, not fewer. An IP address stays whole.
 */
export function scopeSiteKey(origin: string): string | undefined {
  try {
    const { protocol, hostname } = new URL(origin);
    const host = hostname.toLowerCase().replace(/\.$/, "");
    if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return `${protocol}//${host}`;
    const labels = host.split(".");
    const last = labels[labels.length - 1] ?? host;
    return `${protocol}//${LOCAL_NAMES.has(last) ? last : labels.slice(-2).join(".")}`;
  } catch {
    return undefined;
  }
}

/** A frame document's security origin ("null" when opaque), or undefined when it cannot be read. */
async function securityOrigin(frame: OriginFrame): Promise<string | undefined> {
  if (frame.isDetached()) return "null";
  const origin = await withinMs(
    frame.evaluate(() => self.origin, undefined, { isolatedContext: true }),
    ORIGIN_READ_MS,
  ).catch(() => undefined);
  return typeof origin === "string" ? origin : undefined;
}

function withinMs<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// The line limit is measured in UTF-16 code units. A value that spans a cut in a
// long line is read in separate parts, as it is across a newline.
const STREAM_LINE_LIMIT = 65_536;
const STREAM_IDLE_MS = 250;

const streamRedactors = new WeakMap<NodeJS.WritableStream, ReturnType<typeof bufferStream>>();

type WriteCallback = (error?: Error | null) => void;

/**
 * Passes what is written to `stream` (the server's stderr, which a background server keeps in
 * `server.log`) through `redactor` until the returned function is called: a line about a page
 * (a failed health check, a launch error) may hold a URL with a vault value in it. The text is
 * redacted a whole line at a time, so the redactors see a line as one text however many writes
 * make it up (`bufferStream`).
 */
export function redactStream(stream: NodeJS.WritableStream, redactor: Redactor): () => void {
  const state = streamRedactors.get(stream) ?? bufferStream(stream);
  streamRedactors.set(stream, state);
  return state.add(redactor);
}

/**
 * Patches `stream.write` (and `end`) to hold text until a newline and redact each line whole. A
 * partial line is redacted and written at STREAM_LINE_LIMIT, after STREAM_IDLE_MS without a write,
 * when the stream ends, when a redactor stops and when the process exits.
 */
function bufferStream(stream: NodeJS.WritableStream) {
  const redactors = new Map<Redactor, Set<symbol>>();
  const originalWrite = stream.write;
  const originalEnd = (stream as Partial<NodeJS.WritableStream>).end;
  const decoder = new StringDecoder("utf8") as StringDecoder & { readonly lastNeed: number };
  let pending = "";
  const callbacks: { end: number; done: WriteCallback }[] = [];
  let timer: NodeJS.Timeout | undefined;
  let exiting = false;
  let stopFatal: (() => void) | undefined;
  let queued: (() => boolean)[] | undefined;

  const redact = (text: string, active: Iterable<Redactor>) => {
    for (const redactor of active) text = redactor.text(text);
    return text;
  };

  const emit = (text: string, callback?: WriteCallback): boolean => {
    if (exiting && stream === process.stderr && typeof process.stderr.fd === "number") {
      // A POSIX pipe can queue stderr writes. Use the descriptor in blocking mode when exiting.
      const stderr = process.stderr as typeof process.stderr & { _handle?: { setBlocking?(blocking: boolean): void } };
      stderr._handle?.setBlocking?.(true);
      writeFileSync(stderr.fd, text);
      callback?.();
      return true;
    }
    return originalWrite.call(stream, text, "utf8", callback);
  };

  const emitPending = (finish: boolean, active = redactors): boolean => {
    clearTimeout(timer);
    if (finish) pending += decoder.end();
    const parts: string[] = [];
    let start = 0;
    let newline = pending.indexOf("\n");
    while (newline !== -1 || pending.length - start > STREAM_LINE_LIMIT) {
      const cap = start + STREAM_LINE_LIMIT;
      let end = newline === -1 ? cap : Math.min(cap, newline + 1);
      // Keep a surrogate pair intact when a long line is cut.
      if (
        end === cap &&
        /[\uD800-\uDBFF]/.test(pending.charAt(end - 1)) &&
        /[\uDC00-\uDFFF]/.test(pending.charAt(end))
      ) {
        end--;
      }
      parts.push(pending.slice(start, end));
      start = end;
      if (start > newline && newline !== -1) newline = pending.indexOf("\n", start);
    }
    if (finish && start < pending.length) {
      parts.push(pending.slice(start));
      start = pending.length;
    }

    pending = pending.slice(start);
    // The underlying write completes only callbacks whose text is included in this output.
    const waiting = callbacks.findIndex(({ end }) => end > start);
    const ready = callbacks.splice(0, waiting === -1 ? callbacks.length : waiting);
    if (start) for (const callback of callbacks) callback.end -= start;
    if (!finish && (pending || decoder.lastNeed)) timer = setTimeout(flush, STREAM_IDLE_MS).unref();

    if (!parts.length && !ready.length) return true;
    return emit(
      parts.map((part) => redact(part, active.keys())).join(""),
      ready.length
        ? (error) => {
            for (const { done } of ready) done(error);
          }
        : undefined,
    );
  };

  // A redactor or the original writer may write again. Process those writes in order
  // after the current output, outside the current call to the redactor or writer.
  const run = (operation: () => boolean): boolean => {
    if (queued) {
      queued.push(operation);
      return true;
    }
    queued = [];
    try {
      const written = operation();
      for (const next of queued) next();
      return written;
    } finally {
      queued = undefined;
    }
  };

  const flush = () => run(() => emitPending(true));
  const onExit = () => {
    exiting = true;
    flush();
  };

  const accept = (
    chunk: string | ArrayBufferView,
    encoding?: BufferEncoding,
    done?: WriteCallback,
    finish = false,
    active = redactors,
  ): boolean => {
    const bytes =
      typeof chunk === "string"
        ? Buffer.from(chunk, encoding)
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    pending += decoder.write(bytes);
    // A write ending inside a UTF-8 character completes with that character.
    if (done) callbacks.push({ end: pending.length + Number(decoder.lastNeed > 0), done });
    return emitPending(finish, active);
  };

  stream.write = (chunk: unknown, ...rest: [encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback]) => {
    const nested = queued !== undefined;
    // A write made during a stop still belongs to the redactors active at that write.
    const active = nested ? new Map(redactors) : redactors;
    return run(() => {
      if (!active.size || (typeof chunk !== "string" && !ArrayBuffer.isView(chunk))) {
        const flushed = emitPending(true);
        const written = Reflect.apply(originalWrite, stream, [chunk, ...rest]) as boolean;
        return flushed && written;
      }
      const [encoding, callback] = rest;
      const flushed = !nested || emitPending(true);
      // During exit or a reentrant write, each piece of a value split across writes is redacted on its own.
      const written = accept(
        chunk,
        typeof encoding === "string" ? encoding : undefined,
        typeof encoding === "function" ? encoding : callback,
        nested || exiting,
        active,
      );
      return flushed && written;
    });
  };

  if (originalEnd) {
    stream.end = (...args: [chunk?: unknown, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback]) => {
      run(() => {
        const [chunk, encoding, callback] = args;
        let endArgs: unknown[] = args;
        if (redactors.size && (typeof chunk === "string" || ArrayBuffer.isView(chunk))) {
          accept(chunk, typeof encoding === "string" ? encoding : undefined, undefined, true);
          endArgs = [typeof encoding === "function" ? encoding : callback];
        } else {
          emitPending(true);
        }
        // Finish after any writes made while processing the final chunk.
        run(() => {
          Reflect.apply(originalEnd, stream, endArgs);
          return true;
        });
        return true;
      });
      return stream;
    };
  }

  stream.once?.("finish", flush);
  stream.once?.("close", flush);

  return {
    add(redactor: Redactor) {
      if (!redactors.size) {
        process.on("exit", onExit);
        if (stream === process.stderr) stopFatal = redactFatal(stream, onExit);
      }
      const registrations = redactors.get(redactor) ?? new Set<symbol>();
      const registration = Symbol();
      registrations.add(registration);
      redactors.set(redactor, registrations);
      return () => {
        run(() => {
          if (!registrations.has(registration)) return true;
          try {
            return emitPending(true);
          } finally {
            registrations.delete(registration);
            if (!registrations.size) redactors.delete(redactor);
            if (!redactors.size) {
              process.off("exit", onExit);
              stopFatal?.();
              stopFatal = undefined;
            }
          }
        });
      };
    },
  };
}

/**
 * Node prints an uncaught error (or an unhandled rejection, which it raises as one) with a write
 * of its own that a patched `stream.write` never sees, so its message (a URL, a body) would land
 * in `server.log` as it is. While nothing else handles them, this writes out the held partial
 * line, prints the error, as `util.inspect` shows it, through the patched stream and exits with
 * the code Node uses for one (1).
 */
function redactFatal(stream: NodeJS.WritableStream, flushForExit: () => void): () => void {
  const fatal = (error: unknown) => {
    // Another handler owns the error: it prints through the patched stream, and decides.
    if (process.listenerCount("uncaughtException") > 1) return;
    flushForExit();
    // As Node prints it: the stack with the cause and the error's own properties, and a thrown
    // object by its fields rather than "[object Object]".
    stream.write(`${inspect(error)}\n`);
    flushForExit();
    process.exit(1);
  };
  process.on("uncaughtException", fatal);
  return () => process.off("uncaughtException", fatal);
}
