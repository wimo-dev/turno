import { describe, expect, it } from "vitest";
import { MultiMatch } from "../src/multi-match.js";
import { onePassByEnv, Redactor, variantsOf, wellFormed } from "../src/redact.js";

/** A seeded generator (mulberry32), so a failing case can be run again. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)] as T;
  return { next, int, pick };
}

type Rng = ReturnType<typeof rng>;

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SYMBOLS = "-_.~+/=%&?#:;,!$'\"\\<>()*@ []{}|^`";
/** Pieces of the marks the redactor writes, as values a page could store. */
const MARK_PIECES = [
  "masked",
  "asked",
  "ked:",
  "[masked",
  "masked]",
  "[masked]",
  "sked:m",
  ":m1]",
  "vault",
  "[vau",
  "lt: ",
];
const UNICODE = ["é", "ñ", "日本", "😀", "\u{E000}", "\u00A0", "\n", "\t"];
/** UTF-16 code units without their pair, in texts and (their own test below) in masked values. */
const LONE = ["\uD800", "\uDC00"];

function token(r: Rng, min: number, max: number, alphabet = ALNUM): string {
  const n = min + r.int(max - min + 1);
  let s = "";
  for (let i = 0; i < n; i++) s += alphabet[r.int(alphabet.length)];
  return s;
}

const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
const b64url = (v: string) => Buffer.from(v, "utf8").toString("base64url");

/** The forms of a secret a page or a server writes: base64 (plain, URL-safe, padded or not) included. */
function base64Forms(v: string): string[] {
  const plain = b64(v);
  const url = b64url(v);
  return [plain, plain.replace(/=+$/, ""), url, `${url}${"=".repeat((4 - (url.length % 4)) % 4)}`];
}

/** A value a cookie, a storage entry or a URL could hold. */
function value(r: Rng, others: string[]): string {
  switch (r.int(10)) {
    case 0:
      return token(r, 4, 8);
    case 1:
      return token(r, 9, 40, ALNUM + SYMBOLS);
    case 2:
      return r.pick(MARK_PIECES);
    case 3:
      return `${token(r, 2, 6)}${r.pick(UNICODE)}${token(r, 2, 6)}`;
    case 4: {
      // A piece of another value, or one value inside another.
      const o = others.length ? r.pick(others) : token(r, 8, 16);
      return o.length > 6 ? o.slice(r.int(3), o.length - r.int(3)) : `${o}${token(r, 1, 3)}`;
    }
    case 5:
      return r.pick(base64Forms(token(r, 6, 24, ALNUM + SYMBOLS)));
    case 6:
      return `${token(r, 3, 8)}]${token(r, 0, 4)}[${token(r, 3, 8)}`;
    case 7:
      return `eyJ${token(r, 16, 48, `${ALNUM}-_`)}.${token(r, 16, 40, `${ALNUM}-_`)}`;
    default:
      return token(r, 16, 48);
  }
}

/** A text that holds `values` (and some that it does not) the ways tool results hold them. */
function text(r: Rng, values: string[], size: number): string {
  const parts: string[] = [];
  let length = 0;
  while (length < size) {
    const v = values.length ? r.pick(values) : token(r, 8, 20);
    let part: string;
    switch (r.int(14)) {
      case 0:
        part = `https://app.example.com/cb?session=${encodeURIComponent(wellFormed(v))}&page=${r.int(9)}`;
        break;
      case 1:
        part = `https://api.example.com/v1?access_token=${token(r, 20, 40)}&id=${r.int(999)} `;
        break;
      case 2:
        part = JSON.stringify({ token: v, n: r.int(100) });
        break;
      case 3:
        part = `<input value="${r.pick(variantsOf(v.length >= 4 ? v : `${v}xxxx`))}">`;
        break;
      case 4:
        part = r.pick(base64Forms(v));
        break;
      case 5: {
        // A base64 form split where a chunk of a stream would end.
        const b = r.pick(base64Forms(v));
        const at = 1 + r.int(Math.max(1, b.length - 1));
        part = `${b.slice(0, at)}\n${b.slice(at)}`;
        break;
      }
      case 6:
        part = `[masked:${token(r, 6, 10)}] ${v} [masked]`;
        break;
      case 7:
        part = `${v}${r.pick(values.length ? values : [v])}`;
        break;
      case 8:
        part = `textbox "Password": ${v}`;
        break;
      case 9:
        part = `cookie=${v}; Path=/; ${token(r, 4, 10)}=${token(r, 8, 30)}`;
        break;
      case 10:
        part = r.pick([...UNICODE, ...LONE]) + v + r.pick([...UNICODE, ...LONE]);
        break;
      case 11:
        part = `- link "Next" [ref=e${r.int(900)}]: /url: https://shop.example.com/p?ref=${token(r, 6, 12)}`;
        break;
      default:
        part = token(r, 20, 120, `${ALNUM}     .,\n`);
    }
    parts.push(part);
    length += part.length + 1;
  }
  return parts.join(r.next() < 0.5 ? "\n" : " ");
}

/** Two redactors, the current search and the one-pass one, with the same marks. */
function pair(liveValues?: number, budget?: number) {
  let a = 0;
  let b = 0;
  const reference = new Redactor({ markId: () => `m${++a}`, ...(liveValues === undefined ? {} : { liveValues }) });
  const onePass = new Redactor({
    markId: () => `m${++b}`,
    onePass: { from: 0, ...(budget === undefined ? {} : { budget }) },
    ...(liveValues === undefined ? {} : { liveValues }),
  });
  const both = (op: (r: Redactor) => void) => {
    op(reference);
    op(onePass);
  };
  const same = (input: string, now = 1_000) => {
    const want = reference.text(input, now);
    const got = onePass.text(input, now);
    if (got !== want) {
      let at = 0;
      while (at < want.length && want[at] === got[at]) at++;
      throw new Error(
        `one-pass differs at ${at}: want ${JSON.stringify(want.slice(Math.max(0, at - 40), at + 40))}, got ${JSON.stringify(got.slice(Math.max(0, at - 40), at + 40))}`,
      );
    }
    return want;
  };
  return { reference, onePass, both, same };
}

describe("MultiMatch", () => {
  it("finds exactly the needles text.includes finds", () => {
    const r = rng(7);
    for (let round = 0; round < 200; round++) {
      const needles = Array.from({ length: 1 + r.int(40) }, () =>
        token(r, 1, 6, r.next() < 0.5 ? "ab" : `ab${UNICODE.join("")}${LONE.join("")}[]`),
      );
      const hay = token(r, 0, 200, `ab${UNICODE.join("")}${LONE.join("")}[]`);
      const found = new MultiMatch(needles).find(hay);
      for (const n of needles)
        expect(found.has(n), `${JSON.stringify(n)} in ${JSON.stringify(hay)}`).toBe(hay.includes(n));
    }
  });

  it("never reports an empty needle", () => {
    expect([...new MultiMatch(["", "ab"]).find("xab")]).toEqual(["ab"]);
  });

  it("finds needles that end inside other needles, and repeated ones", () => {
    const found = new MultiMatch(["he", "she", "his", "hers", "she", "e"]).find("ushers");
    expect([...found].sort()).toEqual(["e", "he", "hers", "she"]);
  });
});

describe("the one-pass redactor in lockstep with the current one", () => {
  it("is off unless its setting turns it on", () => {
    expect(onePassByEnv({})).toBe(false);
    expect(onePassByEnv({ TURNO_BROWSER_REDACT_ONE_PASS: "0" })).toBe(false);
    for (const on of ["1", "on", "true", "YES"]) expect(onePassByEnv({ TURNO_BROWSER_REDACT_ONE_PASS: on })).toBe(true);
  });

  it("writes the same text on a fuzz corpus, base64 forms and mark pieces included", () => {
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed);
      const { both, same } = pair(seed % 3 === 0 ? 4 : undefined);
      const values: string[] = [];
      for (let i = 0; i < 6 + r.int(40); i++) values.push(value(r, values));
      const secret = token(r, 8, 20, ALNUM + SYMBOLS);
      both((x) => x.add(secret, "app password"));
      // Each draw is made once, outside `both`, so the two redactors get the same arguments.
      const name = token(r, 5, 9);
      if (r.next() < 0.5) both((x) => x.addName(name, "app username"));
      const field = r.pick(values);
      if (r.next() < 0.5) both((x) => x.addField(field, "[masked]"));
      const stored = values.slice(0, Math.ceil(values.length / 2));
      both((x) => x.maskStream(stored, "[masked]"));
      if (r.next() < 0.5) both((x) => x.maskLive(values.slice(-8), "[masked]"));
      for (const v of values.slice(-3)) {
        const word = r.next() < 0.3;
        both((x) => x.addMasked(v, "[masked]", word));
      }
      // Several texts in turn: each teaches the URL mask values the next ones must hide.
      for (let t = 0; t < 4; t++) {
        const input = text(r, [...values, secret, ...base64Forms(secret)], 200 + r.int(3_000));
        expect(() => same(input), `seed ${seed}, text ${t}`).not.toThrow();
      }
    }
  });

  it("writes the same text on large documents with 4,096 masked values", () => {
    const r = rng(99);
    const { both, same } = pair();
    const values = Array.from({ length: 4_096 }, (_, i) => (i % 97 === 0 ? value(r, []) : token(r, 12, 40)));
    both((x) => x.maskStream(values, "[masked]"));
    both((x) => x.add("hunter2-Secret!", "app password"));
    for (const size of [64 * 1024, 1024 * 1024]) {
      const input = text(r, values.slice(0, 512).concat("hunter2-Secret!"), size);
      const out = same(input);
      expect(out).not.toContain("hunter2-Secret!");
    }
  });

  it("hides values that only match across or inside the marks it writes", () => {
    const { both, same } = pair();
    both((x) => x.maskStream(["Zq8Lw3Vn5Rt2", "masked", "ked]Zq", "]Zq8L"], "[masked]"));
    const out = same("a Zq8Lw3Vn5Rt2 b https://a.example/cb?session=Zq8Lw3Vn5Rt2Yp7Kd4Hs&x=1 masked");
    expect(out).not.toContain("Zq8Lw3Vn5Rt2");
    // "masked" first matches inside the mark the first value leaves, and "]Zq8L" across its end:
    // neither is in the text as given.
    const run = "xZq8Lw3Vn5Rt2Zq8L";
    expect(same(run)).toBe("x[[masked][masked]");
  });

  it("writes the same text when masked values hold a UTF-16 code unit without its pair", () => {
    for (let seed = 300; seed < 340; seed++) {
      const r = rng(seed);
      const { both, same } = pair(seed % 2 === 0 ? 4 : undefined);
      const values: string[] = [];
      for (let i = 0; i < 12; i++) {
        const v = value(r, values);
        const at = r.int(v.length + 1);
        values.push(r.next() < 0.5 ? `${v.slice(0, at)}${r.pick(LONE)}${v.slice(at)}` : v);
      }
      both((x) => x.maskStream(values.slice(0, 6), "[masked]"));
      both((x) => x.maskLive(values.slice(6, 9), "[masked]"));
      for (const v of values.slice(9)) both((x) => x.addMasked(v, "[masked]", false));
      // The forms a page writes: as stored, with U+FFFD in place of the unit, and percent-encoded.
      const forms = values.flatMap((v) => [v, wellFormed(v)]);
      for (let t = 0; t < 3; t++) {
        const input = `${text(r, forms, 1_500)} https://app.example.com/cb?v=${encodeURIComponent(wellFormed(r.pick(forms)))}`;
        expect(() => same(input), `seed ${seed}, text ${t}`).not.toThrow();
      }
    }
  });

  it("writes the same text when the masked values are over the search's budget", () => {
    for (let seed = 200; seed < 230; seed++) {
      const r = rng(seed);
      const { both, same } = pair(undefined, 40 + r.int(200));
      const values: string[] = [];
      for (let i = 0; i < 20; i++) values.push(value(r, values));
      both((x) => x.maskStream(values, "[masked]"));
      for (let t = 0; t < 3; t++) expect(() => same(text(r, values, 2_000)), `seed ${seed}`).not.toThrow();
    }
  });

  it("indexes only the masked values, under a budget of code units", () => {
    // A white-box look at the search, the only place a long sensitive field could cost memory.
    const searchOf = (x: Redactor) => (x as unknown as { search?: { match?: unknown; values: Set<string> } }).search;
    const { both, same, onePass } = pair(undefined, 10_000);
    both((x) => x.addField("f".repeat(200_000), "[masked]"));
    both((x) => x.maskStream(["Zq8Lw3Vn5Rt2Yp7K", "Ab3Cd4Ef5Gh6Ij7K"], "[masked]"));
    same("a Zq8Lw3Vn5Rt2Yp7K b");
    expect(searchOf(onePass)?.match).toBeDefined();
    expect([...(searchOf(onePass)?.values ?? [])].sort()).toEqual(["Ab3Cd4Ef5Gh6Ij7K", "Zq8Lw3Vn5Rt2Yp7K"]);
    both((x) => x.maskStream(["x".repeat(20_000)], "[masked]"));
    same(`a Zq8Lw3Vn5Rt2Yp7K b ${"x".repeat(20_000)}`);
    expect(searchOf(onePass)?.match).toBeUndefined();
  });

  it("leaves a base64 form of a vault value as the current redactor does", () => {
    // The current redactor is the reference: a form both miss is reported, not hidden here.
    const { both, same } = pair();
    both((x) => x.add("s3cret-Value!", "app password"));
    const forms = base64Forms("s3cret-Value!");
    const out = same(forms.join(" "));
    expect(out).toBe(forms.join(" "));
  });
});
