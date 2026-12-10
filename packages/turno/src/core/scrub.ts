/**
 * Remove what must never be shown or stored from the output of a remote command: authorization
 * links and pairing codes. A line that carries one is dropped whole, never masked or passed through,
 * and so is the line that holds its continuation. Remote output is never printed raw either:
 * terminal escapes and control characters are removed from every line that is kept.
 * Over-dropping is the safe side; a missed secret is not.
 */

export type Dropped = "auth-link" | "pairing";

/** Terminal escapes, longest forms first: OSC strings, DCS-style strings, CSI sequences, any other ESC. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
const OSC = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
const DCS = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c\n]*(?:\x1b\\|\x9c)?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
const ESC = /\x1b[ -/]*[0-~]?/g;
/** C0 and C1 controls other than tab and newline (this includes carriage return). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Words that make a path, query, fragment or non-web URL a credential or a pairing step. */
const KEYWORDS = ["code", "state", "token", "key", "auth", "pair", "device", "secret", "sig", "otp"] as const;
const KEYWORD = new RegExp(KEYWORDS.join("|"), "i");
/** The name that starts a parameter or path segment: a run of word characters, dots, percent signs and dashes. */
const NAME = /^[\w.%-]*/;
/** What separates the parameters of a query or fragment; a name may start right after one. */
const PARAM_SEPARATOR = /[&?#;]/;
const PAIR = /pair/i;
const PAIRING_TEXT = /pair(ing)?[\s_.-]*(code|token|key|secret|pin)/i;
/** A JSON (or Python repr) field whose name says the value is a secret. */
const SECRET_FIELD = /["'](?:code|token|secret|key)["']\s*:/i;
/** A label that ends in ":" and says a secret value follows. */
const VALUE_LABEL = /\b(?:code|token|secret|passcode|pin)\b/i;
/** Text that announces an authorization link, so the line goes even when the link is on the next one. */
const LINK_NOTICE = /requires an additional check|to authenticate,? visit/i;
/**
 * The shape of a sign-in check link: a host that starts with `login.` and a path `/a/<id>`, the id at
 * least four letters and digits. It carries no keyword, so it is told by its shape alone.
 */
const AUTH_SHAPE = /:\/\/(?:[^\s/@]*@)?login\.[a-z0-9.-]+(?::\d+)?\/a\/[a-z0-9]{4}/i;
/** A line with nothing but comment markers (`#`, `//`, `;`) and spaces: blank for what may continue. */
const MARKERS_ONLY = /^\s*(?:(?:#|\/\/|;)\s*)*$/;

const SCHEME_CHAR = /[a-z0-9+.-]/i;
const LETTER = /[a-z]/i;
/** A URL cut where it still expects more: its next character is on the following line. */
const OPEN_END = /[/=?&#%+_-]$/;

function stripControls(text: string): string {
  return text.replace(OSC, "").replace(DCS, "").replace(CSI, "").replace(ESC, "").replace(CONTROLS, "");
}

/** The last whitespace-separated word of `s`; empty when `s` ends in whitespace. */
function lastWord(s: string): string {
  return s.slice(Math.max(s.lastIndexOf(" "), s.lastIndexOf("\t")) + 1);
}

/** Replace the ASCII `%XX` escapes of `s`; never throws, whatever else the text holds. */
function percentDecode(s: string): string {
  return s.replace(/%([0-7][0-9a-f])/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/**
 * The URL-like words of `s`: each runs from its scheme to the next whitespace, whatever brackets or
 * quotes it holds. A later scheme in the same word stays inside the rest of the first.
 */
function urlParts(s: string): { scheme: string; rest: string }[] {
  const found: { scheme: string; rest: string }[] = [];
  for (const word of s.split(/\s+/)) {
    for (let at = word.indexOf("://"); at >= 0; at = word.indexOf("://", at + 3)) {
      let start = at;
      while (start > 0 && SCHEME_CHAR.test(word.charAt(start - 1))) start--;
      while (start < at && !LETTER.test(word.charAt(start))) start++;
      if (start < at) {
        found.push({ scheme: word.slice(start, at).toLowerCase(), rest: word.slice(at + 3) });
        break;
      }
    }
  }
  return found;
}

/** The part of a URL that is tested for keywords: the whole rest of a non-web URL, the path onward of a web one. */
function regionOf(scheme: string, rest: string): string | undefined {
  if (scheme !== "http" && scheme !== "https") return rest;
  const cut = rest.search(/[/?#]/);
  return cut < 0 ? undefined : rest.slice(cut);
}

/** What kind of secret a URL carries, or undefined when it is an ordinary link. */
function urlKind({ scheme, rest }: { scheme: string; rest: string }): Dropped | undefined {
  const region = regionOf(scheme, rest);
  if (region === undefined) return undefined;
  const once = percentDecode(region);
  const variants = [region, once, percentDecode(once)];
  if (!variants.some((v) => KEYWORD.test(v))) return undefined;
  return variants.some((v) => PAIR.test(v)) ? "pairing" : "auth-link";
}

/** Whether `s` holds a link in the shape of a sign-in check link, spelled out or percent-encoded. */
function hasAuthShape(s: string): boolean {
  const once = percentDecode(s);
  return [s, once, percentDecode(once)].some((v) => AUTH_SHAPE.test(v));
}

function urlKinds(s: string): Dropped[] {
  const kinds = new Set<Dropped>();
  if (hasAuthShape(s)) kinds.add("auth-link");
  for (const part of urlParts(s)) {
    const kind = urlKind(part);
    if (kind !== undefined) kinds.add(kind);
  }
  return [...kinds];
}

function lineKinds(line: string): Dropped[] {
  const kinds = new Set<Dropped>(urlKinds(line));
  if (LINK_NOTICE.test(line)) kinds.add("auth-link");
  const label = line.trimEnd().endsWith(":") && VALUE_LABEL.test(line);
  if (PAIRING_TEXT.test(line) || SECRET_FIELD.test(line) || label) kinds.add("pairing");
  return [...kinds];
}

/** A keyword that starts in `before` and ends in `after`, so it needs characters from both. */
function straddling(before: string, after: string): (typeof KEYWORDS)[number] | undefined {
  const b = before.toLowerCase();
  const joined = b + after.toLowerCase();
  for (const word of KEYWORDS) {
    for (let at = Math.max(0, b.length - word.length + 1); at < b.length; at++) {
      if (joined.startsWith(word, at)) return word;
    }
  }
  return undefined;
}

/**
 * A URL cut right before its secret: the line ends where more of the URL is expected (`? & # = /`)
 * and the next line starts with a parameter or path segment named for a keyword, so the keyword is
 * wholly on the second line. A name followed by ":" counts only after a query separator, never
 * after a trailing slash, where it is an ordinary label such as `State: running`.
 */
function startsSecret(tail: string, head: string): Dropped | undefined {
  if (!/[?&#=/]$/.test(tail)) return undefined;
  const inQuery = !tail.endsWith("/");
  const once = percentDecode(head);
  for (const word of [head, once, percentDecode(once)]) {
    const found = secretParam(word) ?? (inQuery ? secretName(word, ":") : undefined);
    if (found !== undefined) return PAIR.test(found) ? "pairing" : "auth-link";
  }
  return undefined;
}

/**
 * The keyword in the name that starts `segment`, when that name ends right before one of `enders`.
 * Each step is a single forward scan with nothing to backtrack, so a long name stays linear.
 */
function secretName(segment: string, enders: string): string | undefined {
  const name = NAME.exec(segment)?.[0] ?? "";
  const next = segment.charAt(name.length);
  if (next === "" || !enders.includes(next)) return undefined;
  return KEYWORD.exec(name)?.[0];
}

/**
 * The keyword of the first parameter or path segment of `word` that is named for one and ends in "="
 * or "/"; a name starts the word or follows `& ? # ;`.
 */
function secretParam(word: string): string | undefined {
  for (const segment of word.split(PARAM_SEPARATOR)) {
    const found = secretName(segment, "=/");
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * A URL that ends one line and goes on at the start of the next: the kind the two lines carry
 * together, when neither carries it alone. A keyword counts only when it straddles the break, so an
 * ordinary line after a finished link is never taken for the rest of that link; a link in the shape
 * of a sign-in check link counts wherever the break falls in it.
 */
function joinedKinds(prev: string, line: string): Dropped[] {
  const tail = lastWord(prev);
  const head = line.replace(/^[\s#]+/, "").split(/\s/, 1)[0] ?? "";
  const part = urlParts(tail)[0];
  if (part === undefined || head === "" || head.includes("://") || urlKinds(tail).length > 0) return [];
  if (hasAuthShape(tail + head)) return ["auth-link"];
  const open = startsSecret(tail, head);
  if (open !== undefined) return [open];
  let before = regionOf(part.scheme, part.rest);
  let after = head;
  for (let round = 0; before !== undefined && round < 3; round++) {
    const word = straddling(before, after);
    if (word !== undefined) return [word === "pair" ? "pairing" : "auth-link"];
    before = percentDecode(before);
    after = percentDecode(after);
  }
  return [];
}

/** Whether the secret a dropped line announces or starts may continue on the next non-blank line. */
function mayContinue(line: string): boolean {
  const s = line.trimEnd();
  const word = lastWord(s);
  return (
    s.endsWith(":") || (word.includes("://") && OPEN_END.test(word)) || LINK_NOTICE.test(s) || PAIRING_TEXT.test(s)
  );
}

/** The lines of `text` without controls, and what each one carries (undefined for a line that is kept). */
function scan(text: string): { lines: string[]; hits: (Set<Dropped> | undefined)[] } {
  const lines = stripControls(text).split("\n");
  const hits: (Set<Dropped> | undefined)[] = lines.map(() => undefined);
  const mark = (i: number, kinds: Iterable<Dropped>): void => {
    for (const kind of kinds) {
      const set = hits[i] ?? new Set<Dropped>();
      set.add(kind);
      hits[i] = set;
    }
  };

  lines.forEach((line, i) => {
    mark(i, lineKinds(line));
    const prev = lines[i - 1];
    if (prev !== undefined) {
      const together = joinedKinds(prev, line);
      mark(i - 1, together);
      mark(i, together);
    }
  });

  lines.forEach((line, i) => {
    const kinds = hits[i];
    if (kinds === undefined || !mayContinue(line)) return;
    let next = i + 1;
    while (next < lines.length && MARKERS_ONLY.test(lines[next] ?? "")) next++;
    if (next < lines.length) mark(next, kinds);
  });
  return { lines, hits };
}

/** `text` without the lines that carry an authorization link or a pairing code, and the kinds removed. */
export function scrubRemote(text: string): { text: string; dropped: Dropped[] } {
  const { lines, hits } = scan(text);
  const dropped = new Set<Dropped>();
  for (const kinds of hits) for (const kind of kinds ?? []) dropped.add(kind);
  return { text: lines.filter((_, i) => hits[i] === undefined).join("\n"), dropped: [...dropped] };
}

/**
 * The first web link on a line `scrubRemote` drops as an authorization link, whole, for
 * `turno host doctor --open` to hand to a browser. The caller passes it on as an argument and
 * keeps it nowhere: never in output, errors, the journal, state or logs.
 */
export function firstAuthUrl(text: string): string | undefined {
  const { lines, hits } = scan(text);
  for (const [i, line] of lines.entries()) {
    if (!hits[i]?.has("auth-link")) continue;
    const url = /https?:\/\/[^\s"'<>]+/i.exec(line)?.[0]?.replace(/[.,;:]+$/, "");
    if (url) return url;
  }
  return undefined;
}

/** The first non-empty line of `text`, scrubbed and cut: enough to say what a program complained about. */
export function firstLine(text: string): string | undefined {
  return scrubRemote(text)
    .text.split("\n")
    .find((l) => l.trim())
    ?.trim()
    .slice(0, 200);
}

/** The one line shown instead of an authorization link; it names the host and never the link. */
export function authNotice(host: string): string {
  return `${host} asks to authorize the connection in a browser`;
}
