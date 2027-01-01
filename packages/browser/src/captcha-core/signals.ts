/**
 * The TypeScript twin of `native/turno-captcha-core/src/signals.rs`: what a captcha's own
 * network traffic says, as a short status line, never a token, a challenge's text or a person's
 * data. Same shapes, same strictness, same output texts: the oracle compares the two on generated
 * bodies as well as on the recorded ones.
 */

/** What a response says about the challenge, as a stable text the reputation log can hold. */
export type Verdict =
  | { kind: "recaptcha"; accepted: boolean }
  | { kind: "recaptcha-challenge"; challenge: RecaptchaChallenge; rows: number; cols: number }
  | { kind: "geetest"; status: GeetestStatus; accepted?: boolean }
  | { kind: "unknown" };

type RecaptchaChallenge = "image" | "image-dynamic" | "text" | "other";
type GeetestStatus = "success" | "error" | "other";

/** The body without the XSSI prefix `)]}'` and the line break after it, trimmed. */
function stripXssi(body: Uint8Array): Uint8Array {
  let start = 0;
  // `)]}'`: a right parenthesis, a right bracket, a right brace and a straight quote.
  if (body.length >= 4 && body[0] === 0x29 && body[1] === 0x5d && body[2] === 0x7d && body[3] === 0x27) start = 4;
  if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
  else if (body[start] === 0x0a) start += 1;
  return trim(body.subarray(start));
}

const isSpace = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

function trim(body: Uint8Array): Uint8Array {
  let start = 0;
  while (start < body.length && isSpace(body[start]!)) start++;
  let end = body.length;
  while (end > start && isSpace(body[end - 1]!)) end--;
  return body.subarray(start, end);
}

const decoder = new TextDecoder("utf-8", { fatal: true });

type Value = null | boolean | number | { s: true } | Value[] | { o: true };

/** A JSON reader for the shapes these answers use; strings are kept as their type only. */
class Reader {
  private at = 0;
  constructor(private readonly body: Uint8Array) {}

  private byte(): number | undefined {
    return this.body[this.at];
  }

  private skip(): void {
    while (this.at < this.body.length && isSpace(this.body[this.at]!)) this.at++;
  }

  private expect(b: number): boolean {
    this.skip();
    if (this.byte() !== b) return false;
    this.at++;
    return true;
  }

  root(): Value | undefined {
    const value = this.value(0);
    if (value === undefined) return undefined;
    this.skip();
    return this.at === this.body.length ? value : undefined;
  }

  private value(depth: number): Value | undefined {
    if (depth > 32) return undefined;
    this.skip();
    const b = this.byte();
    if (b === undefined) return undefined;
    if (b === 0x5b) return this.array(depth + 1);
    if (b === 0x22) return this.string() ? { s: true } : undefined;
    if (b === 0x7b) return this.object(depth + 1);
    const text = (word: string, value: Value) => {
      for (let i = 0; i < word.length; i++) if (this.body[this.at + i] !== word.charCodeAt(i)) return undefined;
      this.at += word.length;
      return value;
    };
    if (b === 0x74) return text("true", true);
    if (b === 0x66) return text("false", false);
    if (b === 0x6e) return text("null", null);
    if (b === 0x2d || (b >= 0x30 && b <= 0x39)) return this.number();
    return undefined;
  }

  private number(): Value | undefined {
    const start = this.at;
    const digit = () => {
      let n = 0;
      while (this.at < this.body.length && this.body[this.at]! >= 0x30 && this.body[this.at]! <= 0x39) {
        this.at++;
        n++;
      }
      return n;
    };
    if (this.byte() === 0x2d) this.at++;
    if (digit() === 0) return undefined;
    if (this.byte() === 0x2e) {
      this.at++;
      digit();
    }
    if (this.byte() === 0x65 || this.byte() === 0x45) {
      this.at++;
      if (this.byte() === 0x2b || this.byte() === 0x2d) this.at++;
      digit();
    }
    const text = decoder.decode(this.body.subarray(start, this.at));
    const n = Number(text);
    return Number.isNaN(n) ? undefined : n;
  }

  private string(): boolean {
    if (!this.expect(0x22)) return false;
    for (;;) {
      const b = this.byte();
      if (b === undefined) return false;
      if (b === 0x22) {
        this.at++;
        return true;
      }
      if (b === 0x5c) {
        this.at++;
        const e = this.byte();
        if (e === undefined) return false;
        if (e === 0x75) {
          for (let i = 1; i <= 4; i++) {
            const h = this.body[this.at + i];
            if (h === undefined || !/[0-9a-fA-F]/.test(String.fromCharCode(h))) return false;
          }
          this.at += 5;
        } else if (e === 0x22 || e === 0x5c || e === 0x2f || "bfnrt".includes(String.fromCharCode(e))) {
          this.at++;
        } else return false;
      } else if (b <= 0x1f) return false;
      else this.at++;
    }
  }

  private array(depth: number): Value | undefined {
    if (!this.expect(0x5b)) return undefined;
    const items: Value[] = [];
    this.skip();
    if (this.byte() === 0x5d) {
      this.at++;
      return items;
    }
    for (;;) {
      const v = this.value(depth);
      if (v === undefined) return undefined;
      items.push(v);
      this.skip();
      if (this.byte() === 0x2c) this.at++;
      else if (this.byte() === 0x5d) {
        this.at++;
        return items;
      } else return undefined;
    }
  }

  private object(depth: number): Value | undefined {
    if (!this.expect(0x7b)) return undefined;
    this.skip();
    if (this.byte() === 0x7d) {
      this.at++;
      return { o: true };
    }
    for (;;) {
      if (!this.string()) return undefined;
      if (!this.expect(0x3a)) return undefined;
      if (this.value(depth) === undefined) return undefined;
      this.skip();
      if (this.byte() === 0x2c) this.at++;
      else if (this.byte() === 0x7d) {
        this.at++;
        return { o: true };
      } else return undefined;
    }
  }
}

/** The bytes between the first two quotes: the engine name, kept as text. */
function firstString(body: Uint8Array): string | undefined {
  const start = body.indexOf(0x22);
  if (start === -1) return undefined;
  const end = body.indexOf(0x22, start + 1);
  if (end === -1) return undefined;
  return decoder.decode(body.subarray(start + 1, end));
}

/** reCAPTCHA's answer from a `reload`, `userverify` or `payload` body. */
export function parseRecaptcha(body: Uint8Array): Verdict {
  const text = stripXssi(body);
  const root = new Reader(text).root();
  if (!Array.isArray(root) || root[0] === null || typeof root[0] !== "object" || !("s" in root[0]))
    return { kind: "unknown" };
  const engine = firstString(text);
  if (engine === "uvresp") {
    const code = root[2];
    if (typeof code !== "number") return { kind: "unknown" };
    return { kind: "recaptcha", accepted: code === 1 };
  }
  if (engine !== "rresp") return { kind: "unknown" };
  const challenge = root[4];
  if (!Array.isArray(challenge)) return { kind: "recaptcha-challenge", challenge: "other", rows: 0, cols: 0 };
  const meta = challenge[1];
  if (!Array.isArray(meta)) return { kind: "unknown" };
  const number = (i: number) => (typeof meta[i] === "number" ? Math.trunc(meta[i] as number) : 0);
  const rows = number(3);
  const cols = number(4);
  const dynamic = challenge[2] === 0 || rows === 0 || cols === 0;
  const kind: RecaptchaChallenge =
    rows === 1 && cols === 1 && !dynamic
      ? "text"
      : rows > 1 && cols > 1
        ? dynamic
          ? "image-dynamic"
          : "image"
        : rows === 0 || cols === 0
          ? "image-dynamic"
          : "other";
  return { kind: "recaptcha-challenge", challenge: kind, rows, cols };
}

/** The value of a string field, as raw bytes, when it is a string. */
function stringField(body: Uint8Array, key: string): string | undefined {
  const needle = new TextEncoder().encode(key);
  let at = -1;
  outer: for (let i = 0; i + needle.length <= body.length; i++) {
    for (let k = 0; k < needle.length; k++) if (body[i + k] !== needle[k]) continue outer;
    at = i;
    break;
  }
  if (at === -1) return undefined;
  let i = at + needle.length;
  while (isSpace(body[i] ?? 0) && i < body.length) i++;
  if (body[i] !== 0x3a) return undefined;
  i++;
  while (isSpace(body[i] ?? 0) && i < body.length) i++;
  if (body[i] !== 0x22) return undefined;
  const start = i + 1;
  const rest = body.subarray(start);
  let end = -1;
  for (let k = 0; k < rest.length; k++) {
    if (rest[k] === 0x22) {
      end = k;
      break;
    }
    if (rest[k] === 0x5c) return undefined;
  }
  if (end === -1) return undefined;
  return decoder.decode(rest.subarray(0, end));
}

/** GeeTest's answer from a `/load` or `/verify` body, JSONP `callback({...})` or bare JSON. */
export function parseGeetest(body: Uint8Array): Verdict {
  const text = stripXssi(body);
  let start = -1;
  for (let i = 0; i < text.length; i++)
    if (text[i] === 0x7b) {
      start = i;
      break;
    }
  let end = -1;
  for (let i = text.length - 1; i >= 0; i--)
    if (text[i] === 0x7d) {
      end = i;
      break;
    }
  if (start === -1 || end < start) return { kind: "unknown" };
  const obj = new Reader(text.subarray(start, end + 1)).root();
  if (obj === null || typeof obj !== "object" || Array.isArray(obj) || !("o" in obj)) return { kind: "unknown" };
  const raw = stringField(text, '"status"');
  const status: GeetestStatus | undefined =
    raw === "success" ? "success" : raw === "error" ? "error" : raw === undefined ? undefined : "other";
  if (status === undefined) return { kind: "unknown" };
  const result = stringField(text, '"result"');
  return { kind: "geetest", status, ...(result === undefined ? {} : { accepted: result === "success" }) };
}

/** The cookie names one `set-cookie` header sets, splitting on the commas that join several. */
export function setCookieNames(header: string): string[] {
  return header
    .split(",")
    .map((part) => part.trim().split(";")[0]!.split("=")[0]!.trim())
    .filter((name) => name !== "");
}

/** Whether any `set-cookie` header set Cloudflare's clearance cookie. */
export function hasClearance(headers: readonly string[]): boolean {
  return headers.some((h) => setCookieNames(h).includes("cf_clearance"));
}

/** The verdict's stable text, the one the Rust side prints. */
export function verdictText(v: Verdict): string {
  switch (v.kind) {
    case "recaptcha":
      return `recaptcha:${v.accepted ? "pass" : "fail"}`;
    case "recaptcha-challenge":
      return `recaptcha-challenge:${v.challenge}:${v.rows}x${v.cols}`;
    case "geetest":
      return `geetest:${v.status}${v.accepted === undefined ? "" : v.accepted ? ":pass" : ":fail"}`;
    case "unknown":
      return "unknown";
  }
}
