/**
 * Remove what must never be shown or stored from the output of a remote command: authorization
 * links and pairing codes. A line that carries one is dropped whole, never masked or passed through.
 */

export type Dropped = "auth-link" | "pairing";

/** A path or query that carries a credential or a pairing step. */
const SECRET_PART = /(^|[/?&_.-])(code|state|token|key|auth|pair|pairing|device)([=/?&_.-]|$)/i;
const PAIRING_WORD = /^(pair|pairing)$/i;
const PAIRING_CODE = /pairing[ -]?code/i;
/** Text that announces an authorization link, so the line goes even when the link is on the next one. */
const LINK_NOTICE = /requires an additional check|to authenticate,? visit/i;
const AUTH_HOST = "login.tailscale.com";
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`)\]]+/gi;

/** What kind of secret a URL carries, or undefined when it is an ordinary link. */
function urlKind(raw: string): Dropped | undefined {
  let parts: string[];
  try {
    const url = new URL(raw);
    if (url.hostname.toLowerCase().endsWith(AUTH_HOST)) return "auth-link";
    parts = [url.pathname, url.search, url.hash];
  } catch {
    // An unparseable URL cannot be judged, so it is judged as plain text.
    parts = [raw];
  }
  for (const part of parts) {
    const word = SECRET_PART.exec(part)?.[2];
    if (word !== undefined) return PAIRING_WORD.test(word) ? "pairing" : "auth-link";
  }
  return undefined;
}

function lineKinds(line: string): Dropped[] {
  const kinds = new Set<Dropped>();
  if (PAIRING_CODE.test(line)) kinds.add("pairing");
  if (LINK_NOTICE.test(line) || line.toLowerCase().includes(AUTH_HOST)) kinds.add("auth-link");
  for (const m of line.matchAll(URL_IN_TEXT)) {
    const kind = urlKind(m[0]);
    if (kind !== undefined) kinds.add(kind);
  }
  return [...kinds];
}

/** `text` without the lines that carry an authorization link or a pairing code, and the kinds removed. */
export function scrubRemote(text: string): { text: string; dropped: Dropped[] } {
  const dropped = new Set<Dropped>();
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const kinds = lineKinds(line);
    for (const kind of kinds) dropped.add(kind);
    if (kinds.length === 0) kept.push(line);
  }
  return { text: kept.join("\n"), dropped: [...dropped] };
}

/** The one line shown instead of an authorization link; it names the host and never the link. */
export function authNotice(host: string): string {
  return `${host} asks to authorize the connection in a browser`;
}
