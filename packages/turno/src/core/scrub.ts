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
const KEYWORD = /code|state|token|key|auth|pair|device|secret|sig|otp/i;
const PAIR = /pair/i;
const PAIRING_TEXT = /pair(ing)?[\s_.-]*(code|token|key|secret|pin)/i;
/** A JSON (or Python repr) field whose name says the value is a secret. */
const SECRET_FIELD = /["'](?:code|token|secret|key)["']\s*:/i;
/** A label that ends in ":" and says a secret value follows. */
const VALUE_LABEL = /\b(?:code|token|secret|passcode|pin)\b/i;
/** Text that announces an authorization link, so the line goes even when the link is on the next one. */
const LINK_NOTICE = /requires an additional check|to authenticate,? visit/i;
const AUTH_HOST = "login.tailscale.com";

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

/** What kind of secret a URL carries, or undefined when it is an ordinary link. */
function urlKind({ scheme, rest }: { scheme: string; rest: string }): Dropped | undefined {
  let region = rest;
  if (scheme === "http" || scheme === "https") {
    const cut = rest.search(/[/?#]/);
    region = cut < 0 ? "" : rest.slice(cut);
  }
  const once = percentDecode(region);
  const variants = [region, once, percentDecode(once)];
  if (!variants.some((v) => KEYWORD.test(v))) return undefined;
  return variants.some((v) => PAIR.test(v)) ? "pairing" : "auth-link";
}

function urlKinds(s: string): Dropped[] {
  const kinds = new Set<Dropped>();
  if (s.toLowerCase().includes(AUTH_HOST)) kinds.add("auth-link");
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

/**
 * A URL that ends one line and goes on at the start of the next: the kinds the two lines carry
 * together, when neither carries them alone.
 */
function joinedKinds(prev: string, line: string): Dropped[] {
  const tail = lastWord(prev);
  const head = line.split(/\s/, 1)[0] ?? "";
  if (!tail.includes("://") || head === "" || head.includes("://") || urlKinds(tail).length > 0) return [];
  return urlKinds(tail + head);
}

/** Whether the secret a dropped line announces or starts may continue on the next non-blank line. */
function mayContinue(line: string): boolean {
  const s = line.trimEnd();
  const word = lastWord(s);
  return (
    s.endsWith(":") || (word.includes("://") && OPEN_END.test(word)) || LINK_NOTICE.test(s) || PAIRING_TEXT.test(s)
  );
}

/** `text` without the lines that carry an authorization link or a pairing code, and the kinds removed. */
export function scrubRemote(text: string): { text: string; dropped: Dropped[] } {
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
    while (next < lines.length && lines[next]?.trim() === "") next++;
    if (next < lines.length) mark(next, kinds);
  });

  const dropped = new Set<Dropped>();
  for (const kinds of hits) for (const kind of kinds ?? []) dropped.add(kind);
  return { text: lines.filter((_, i) => hits[i] === undefined).join("\n"), dropped: [...dropped] };
}

/** The one line shown instead of an authorization link; it names the host and never the link. */
export function authNotice(host: string): string {
  return `${host} asks to authorize the connection in a browser`;
}
