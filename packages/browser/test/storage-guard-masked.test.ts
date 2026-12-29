import { createHash } from "node:crypto";
import type { BrowserContext, Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redact.js";
import { type ScriptStart, StorageGuard } from "../src/storage-guard.js";
import { secretStrings } from "../src/storage-mask.js";

/** A random-looking session value, the same for the same seed: the mask rule keeps it whole. */
const token = (seed: string) => createHash("sha256").update(seed).digest("base64url").slice(0, 32);
const values = (round: string, n: number) => Array.from({ length: n }, (_, i) => token(`${round}-${i}`));

/** HttpOnly session cookies holding `list`, one site per ten cookies. */
function contextWith(list: string[]): BrowserContext {
  const cookies = list.map((value, i) => ({
    name: `sid_${i}`,
    value,
    domain: `.s${Math.floor(i / 10)}.example`,
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  }));
  return { cookies: async () => cookies } as unknown as BrowserContext;
}
const failing = { cookies: () => Promise.reject(new Error("Target closed")) } as unknown as BrowserContext;

/** A page whose localStorage holds `local`; a storage given as null (or no `local`) never answers. */
function pageWith(local?: string[], session: string[] | null = local ? [] : null): Page {
  const read = (items?: string[] | null) =>
    items ? async () => items.map((value, i) => ({ name: `k${i}`, value })) : () => new Promise(() => {});
  return {
    isClosed: () => false,
    url: () => "http://127.0.0.1/",
    localStorage: { items: read(local) },
    sessionStorage: { items: read(session) },
  } as unknown as Page;
}

/** True when `value` no longer shows in a free text that holds it. */
const masked = (r: Redactor, value = "") => !r.text(`document.cookie: sid=${value}; theme=dark`).includes(value);
/** The values of `list[from..to]` (both included) that still show in a free text that holds them. */
function shown(r: Redactor, list: string[], from = 0, to = list.length - 1): number[] {
  const out: number[] = [];
  for (let start = from; start <= to; start += 500) {
    const part = list.slice(start, Math.min(to + 1, start + 500));
    const text = r.text(part.map((v) => `sid=${v};`).join(" "));
    part.forEach((v, i) => {
      if (text.includes(v)) out.push(start + i);
    });
  }
  return out;
}
/** Values masked after the read (URL credentials), as many as the room for them holds. */
const press = (r: Redactor, round: string, n = 4096) => {
  for (const v of values(round, n)) r.addMasked(v, "[masked]");
  return values(round, n);
};
/** A page script that wrote `wrote` to localStorage, in that order. */
const scopeWith = (wrote: string[]) =>
  ({
    ready: Promise.resolve("http://127.0.0.1"),
    writes: { written: wrote.map((value) => ({ name: "k", value, local: true })) },
    readGroup: async () => undefined,
    left: () => false,
    started: () => false,
    loaded: async () => false,
  }) as unknown as ScriptStart;

/**
 * One event: a read of the browser (`cookies` null when the cookie read fails; a storage null when
 * it never answers, and with `held` a dialog ends the read at once; `writes` what a script wrote to
 * localStorage before it), or values masked after it: vault values and sensitive fields first, then
 * URL values.
 */
type Step =
  | {
      read: true;
      cookies: string[] | null;
      local: string[] | null;
      session: string[] | null;
      held?: boolean;
      writes?: string[];
    }
  | { read: false; urls: string[]; vault?: string[]; fields?: string[] };

/**
 * The masking the redactor had before the read's strings were kept (the reference): every string
 * of a read, then every URL value, in the order it came, the 4,096 that came or came again last.
 */
class Reference {
  readonly order = new Set<string>();
  /** The vault values and sensitive fields, and how each reads: never one of the masked strings. */
  readonly held = new Map<string, string>();
  add(value: string): void {
    if (value.length < 4 || this.held.has(value)) return;
    this.order.delete(value);
    this.order.add(value);
    for (const old of this.order) {
      if (this.order.size <= 4096) break;
      this.order.delete(old);
    }
  }
  step(s: Step): void {
    if (!s.read) {
      for (const v of s.vault ?? []) {
        this.held.set(v, "[vault: app password]");
        this.order.delete(v);
      }
      for (const v of s.fields ?? []) {
        if (this.held.has(v)) continue;
        this.held.set(v, "[field]");
        this.order.delete(v);
      }
      for (const v of s.urls) this.add(v);
      return;
    }
    const stream = [...(s.cookies ?? []), ...(s.local ?? []), ...(s.writes ?? []), ...(s.session ?? [])];
    for (const v of stream) for (const part of secretStrings(v)) this.add(part);
  }
}

/** Runs `s` on the guard and the redactor. */
async function run(guard: StorageGuard, r: Redactor, s: Step): Promise<void> {
  if (!s.read) {
    for (const v of s.vault ?? []) r.add(v, "app password");
    for (const v of s.fields ?? []) r.addField(v, "[field]");
    for (const v of s.urls) r.addMasked(v, "[masked]");
    return;
  }
  const page = pageWith(s.local ?? undefined, s.session);
  await guard.refresh(
    s.cookies ? contextWith(s.cookies) : failing,
    page,
    s.held ? Promise.resolve() : undefined,
    s.writes ? scopeWith(s.writes) : undefined,
  );
}

/** The redactor's own lists, for the checks against the reference. */
const sets = (r: Redactor) => r as unknown as { stale: Set<string>; live: Set<string>; entries: Map<string, unknown> };

/** Runs `steps`, and returns the reference and every value they held, for the checks after. */
async function neverWorse(steps: Step[], r = new Redactor()): Promise<{ ref: Reference; r: Redactor }> {
  const guard = new StorageGuard(r);
  const ref = new Reference();
  for (const s of steps) {
    await run(guard, r, s);
    ref.step(s);
  }
  expect(shown(r, [...ref.order]), "a value the reference masks").toEqual([]);
  return { ref, r };
}

/** A seeded random number in [0, 1). */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random sequence of reads (some failed or unfinished) and URL values, over shared values. */
function sequence(seed: number): Step[] {
  const next = random(seed);
  const pool = values(`pool-${seed}`, 9000);
  const pick = (n: number) => {
    const start = Math.floor(next() * (pool.length - n));
    const out = pool.slice(start, start + n);
    for (let i = 0; i < n / 20; i++) out.push(pool[Math.floor(next() * pool.length)] ?? "");
    return out;
  };
  const size = (max: number) => Math.floor(next() * next() * max);
  const steps: Step[] = [];
  for (let k = 0; k < 10; k++) {
    if (next() < 0.35) {
      steps.push({
        read: false,
        urls: next() < 0.5 ? pick(size(5000)) : values(`url-${seed}-${k}`, size(5000)),
        ...(next() < 0.5 ? { vault: pick(size(150)), fields: pick(size(20)) } : {}),
      });
      continue;
    }
    const kind = next();
    const held = kind > 0.85;
    steps.push({
      read: true,
      cookies: next() < 0.15 ? null : pick(size(4500)),
      local: held || kind < 0.05 ? null : pick(size(1500)),
      session: held ? null : pick(size(600)),
      ...(held ? { held } : {}),
      ...(next() < 0.25 ? { writes: pick(size(1000)) } : {}),
    });
  }
  return steps;
}

describe("per value, a string is never shown where the masking before (the reference) hides it", () => {
  // Each of these holds for the reference itself, so for the masking before the read's strings were kept.
  it("S1: the keys read after a large stored value, sessionStorage included", async () => {
    const r = new Redactor();
    const json = values("json", 10_000);
    const [a, b] = [token("after"), token("session")];
    const page = pageWith([JSON.stringify(json), a], [b]);
    await new StorageGuard(r).refresh(contextWith(values("cookie", 200)), page);
    expect(shown(r, [a, b])).toEqual([]);
    expect(shown(r, json, 5906)).toEqual([]);
  });

  it("S2: the newest 4,096 strings of a read of 5,000 cookies", async () => {
    const r = new Redactor();
    const cookies = values("cookie", 5000);
    await new StorageGuard(r).refresh(contextWith(cookies), undefined);
    expect(shown(r, cookies, 904)).toEqual([]);
  });

  it("S3: the web storage, the newest cookies and the URL values after the read", async () => {
    const r = new Redactor();
    const [cookies, stored] = [values("cookie", 3000), values("stored", 1000)];
    await new StorageGuard(r).refresh(contextWith(cookies), pageWith(stored));
    const urls = press(r, "url", 600);
    expect(shown(r, stored)).toEqual([]);
    expect(shown(r, cookies, 504)).toEqual([]);
    expect(shown(r, urls)).toEqual([]);
  });

  it("S4: what a storage read that did not finish found, and the URL values after it", async () => {
    const r = new Redactor();
    const guard = new StorageGuard(r);
    const [cookies, session, part] = [values("cookie", 3000), values("session", 500), values("part", 600)];
    await guard.refresh(contextWith(cookies), pageWith([], session));
    // localStorage answers with 600 new values; sessionStorage does not answer.
    await guard.refresh(contextWith(cookies), pageWith(part, null));
    const urls = press(r, "url", 600);
    expect(shown(r, part)).toEqual([]);
    expect(shown(r, cookies, 104)).toEqual([]);
    expect(shown(r, urls)).toEqual([]);
  });

  it("S5: a value written during the script and still stored, with 3,584 cookies and 600 later writes", async () => {
    const r = new Redactor();
    const [written, later, cookies] = [token("written"), values("later", 600), values("cookie", 3584)];
    const both = [written, ...later];
    await new StorageGuard(r).refresh(contextWith(cookies), pageWith(both), undefined, scopeWith(both));
    expect(shown(r, both)).toEqual([]);
    expect(shown(r, cookies, 89)).toEqual([]);
  });

  it("S6: the cookies of a read of 4,000 and every write, replaced or not", async () => {
    const r = new Redactor();
    const [cookies, wrote] = [values("cookie", 4000), values("wrote", 600)];
    await new StorageGuard(r).refresh(contextWith(cookies), pageWith([wrote[599] ?? ""]), undefined, scopeWith(wrote));
    expect(shown(r, cookies, 504)).toEqual([]);
    expect(shown(r, wrote)).toEqual([]);
  });

  it("S8: the newest 4,096 tokens of one stored value of 120,000, and a text costs about the same", async () => {
    const r = new Redactor();
    const tokens = values("big", 120_000);
    await new StorageGuard(r).refresh(contextWith([]), pageWith([JSON.stringify(tokens)]));
    expect(shown(r, tokens, 115_904)).toEqual([]);
    expect(masked(r, tokens[115_903])).toBe(false);
    const base = new Redactor();
    for (const v of values("base", 4096)) base.addMasked(v, "[masked]");
    const text = `${"- link [ref=e1]: /url: https://example.com/p/1?q=1 lorem ipsum\n".repeat(250)}${tokens[0]}`;
    // The process's CPU time, not the clock: on a busy machine the clock also counts the time the
    // test waits for a core. The tests run one file per process (pool "forks"), so it is this
    // file's work and the engine's own threads, which weigh on both sides. Each sample is ten
    // calls, well above Windows' CPU clock tick of about 16 ms, and the least of seven samples
    // each, taken in turns, is each side's own cost per call.
    const cpu = (x: Redactor) => {
      const t = process.cpuUsage();
      for (let i = 0; i < 10; i++) x.text(text);
      const d = process.cpuUsage(t);
      return (d.user + d.system) / 1000 / 10;
    };
    const runs = Array.from({ length: 7 }, () => [cpu(base), cpu(r)]);
    const b = Math.min(...runs.map(([x]) => x ?? Number.POSITIVE_INFINITY));
    const n = Math.min(...runs.map(([, x]) => x ?? Number.POSITIVE_INFINITY));
    expect(n, `${n} ms against ${b} ms of CPU per call with 4,096 values`).toBeLessThan(2 * b + 5);
  });

  it("S9: the web storage read when the cookie read failed, and the URL values after it", async () => {
    const r = new Redactor();
    const guard = new StorageGuard(r);
    const [cookies, stored] = [values("cookie", 3000), values("stored", 1000)];
    await guard.refresh(contextWith(cookies), undefined);
    await guard.refresh(failing, pageWith(stored));
    const urls = press(r, "url", 600);
    expect(shown(r, stored)).toEqual([]);
    expect(shown(r, cookies, 504)).toEqual([]);
    expect(shown(r, urls)).toEqual([]);
  });

  it("the older strings of a read ahead of the strings it no longer finds", async () => {
    const r = new Redactor();
    const guard = new StorageGuard(r);
    const [first, next] = [values("first", 3000), values("next", 3584)];
    await guard.refresh(contextWith(first), undefined);
    await guard.refresh(contextWith([...first.slice(0, 1000), ...next]), undefined);
    expect(shown(r, first, 488, 999)).toEqual([]);
    expect(shown(r, next)).toEqual([]);
    for (const i of [487, 1000, 2999]) expect(masked(r, first[i]), `first read, value ${i}`).toBe(false);
  });

  it("E1: a failed cookie read and an unfinished storage read at once, then URL values", async () => {
    for (const n of [2000, 3000]) {
      const [cookies, stored] = [values(`cookie-${n}`, n), values(`stored-${n}`, 1500)];
      await neverWorse([
        { read: true, cookies, local: stored, session: [] },
        { read: true, cookies: null, local: null, session: null, held: true },
        { read: false, urls: values(`url-${n}`, n === 2000 ? 1000 : 600) },
      ]);
    }
  });

  it("E2: a full read that finds no storage after one that did, then URL values", async () => {
    const cookies = values("cookie", 3000);
    await neverWorse([
      { read: true, cookies, local: values("stored", 200), session: [] },
      { read: true, cookies, local: [], session: [] },
      { read: false, urls: values("url", 1500) },
    ]);
  });

  it("E3: one value in cookies, both storages and earlier URL values", async () => {
    const cookies = values("cookie", 3000);
    const own = values("own", 500);
    await neverWorse([
      { read: false, urls: [...cookies.slice(0, 200), ...values("early", 300)] },
      {
        read: true,
        cookies,
        local: [...own.slice(0, 250), ...cookies.slice(100, 200)],
        session: [...own.slice(250), ...cookies.slice(0, 50)],
      },
      { read: false, urls: values("url", 800) },
    ]);
  });

  it("E4: long values, values in other scripts, and many cookies", async () => {
    const long = Array.from({ length: 50 }, (_, i) => values(`long-${i}`, 2048).join(""));
    const other = values("other", 300).map((v) => `ñandú-${v}-日本`);
    await neverWorse([
      { read: true, cookies: values("cookie", 3700), local: long, session: other },
      { read: false, urls: values("url", 500) },
    ]);
  });

  it("E5: URL values before the read", async () => {
    await neverWorse([
      { read: false, urls: values("before", 2000) },
      { read: true, cookies: values("cookie", 3000), local: values("stored", 500), session: [] },
      { read: false, urls: values("after", 300) },
    ]);
  });

  it("E6: writes, then a read with no script", async () => {
    const [cookies, wrote] = [values("cookie", 3800), values("wrote", 400)];
    await neverWorse([
      { read: true, cookies, local: [wrote[399] ?? ""], session: [], writes: wrote },
      { read: true, cookies, local: [wrote[399] ?? ""], session: [] },
    ]);
  });

  it("E7: a navigation, where the first page's storage is no longer read, then URL values", async () => {
    const cookies = values("cookie", 3000);
    await neverWorse([
      { read: true, cookies, local: values("first-page", 800), session: [] },
      { read: true, cookies, local: [], session: [] },
      { read: false, urls: values("url", 600) },
    ]);
  });

  it("E8: a usual profile across a navigation, then many URL values", async () => {
    const cookies = values("cookie", 350);
    const { r } = await neverWorse([
      { read: true, cookies, local: values("a", 40), session: [] },
      { read: true, cookies, local: values("b", 40), session: [] },
      { read: false, urls: values("url", 3800) },
    ]);
    // On top of the reference: the cookies of the latest read.
    expect(shown(r, cookies)).toEqual([]);
  });
});

describe("the strings one read of the browser hands to the redactor", () => {
  it("S7: keep a usual profile masked, with the 4,096 URL values after the read", async () => {
    const r = new Redactor();
    const [cookies, stored] = [values("cookie", 350), values("stored", 40)];
    await new StorageGuard(r).refresh(contextWith(cookies), pageWith(stored));
    const urls = press(r, "url");
    // The reference drops all 390 here; the read keeps them, and every URL value too.
    expect(shown(r, [...cookies, ...stored])).toEqual([]);
    expect(shown(r, urls)).toEqual([]);
  });

  it("keep the newest 512 strings of a larger read masked, whatever comes after it", async () => {
    const r = new Redactor();
    const guard = new StorageGuard(r);
    const list = values("one", 9000);
    await guard.refresh(contextWith(list), undefined);
    expect(shown(r, list, 4904)).toEqual([]);
    expect(masked(r, list[4903])).toBe(false);
    await guard.refresh(contextWith(list), undefined);
    expect(masked(r, list[4904]), "the oldest kept value after the same read again").toBe(true);
    const urls = press(r, "url");
    expect(shown(r, list, 8488)).toEqual([]);
    expect(masked(r, list[8487])).toBe(false);
    expect(shown(r, urls)).toEqual([]);
  });

  it("drop the oldest first, in the read's strings and in the others", async () => {
    const r = new Redactor();
    const guard = new StorageGuard(r);
    const [cookies, stored] = [values("cookie", 3000), values("stored", 800)];
    await guard.refresh(contextWith(cookies), pageWith(stored));
    // A navigation: the first page's storage is no longer read.
    await guard.refresh(contextWith(cookies), pageWith([]));
    press(r, "url-1", 600);
    // The cookies came again after the storage, so 600 values push out its oldest 304.
    expect(shown(r, stored, 304)).toEqual([]);
    expect(masked(r, stored[303])).toBe(false);
    // Of the read, the newest go last: 600 values then 4,096 more push out all but its newest 512.
    const [r2, list] = [new Redactor(), values("list", 600)];
    await new StorageGuard(r2).refresh(contextWith(list), undefined);
    const urls = press(r2, "url-2");
    expect(shown(r2, list, 88)).toEqual([]);
    expect(masked(r2, list[87])).toBe(false);
    expect(shown(r2, urls)).toEqual([]);
  });

  it("hand over the cookies, then the web storage", async () => {
    const r = new Redactor();
    const [cookies, stored] = [values("cookie", 3000), values("stored", 1000)];
    await new StorageGuard(r).refresh(contextWith(cookies), pageWith(stored));
    const urls = press(r, "url");
    expect(shown(r, stored, 488)).toEqual([]);
    expect(masked(r, stored[487])).toBe(false);
    expect(masked(r, cookies[2999])).toBe(false);
    expect(shown(r, urls)).toEqual([]);
  });

  it("stay masked after a read whose cookies or web storage could not be read", async () => {
    const r = new Redactor();
    const guard = new StorageGuard(r);
    const [kept, stored] = [values("kept", 1500), values("stored", 1500)];
    await guard.refresh(contextWith(kept), pageWith(stored));
    await guard.refresh(failing, pageWith(), Promise.resolve());
    let urls = press(r, "url-1");
    expect(shown(r, stored, 988)).toEqual([]);
    expect(shown(r, urls)).toEqual([]);
    // With no storage, the cookies the failed read did not find are what it keeps.
    await guard.refresh(failing, undefined);
    urls = press(r, "url-2");
    expect(shown(r, kept, 988)).toEqual([]);
    expect(shown(r, urls)).toEqual([]);
    // Storage that answers in part: what it found is kept, after what the last full read found.
    const part = values("part", 1000);
    await guard.refresh(contextWith([]), pageWith(part, null));
    urls = press(r, "url-3");
    expect(shown(r, part, 488)).toEqual([]);
    expect(shown(r, urls)).toEqual([]);
    // A full read of a page with no storage: the earlier storage values are no longer found.
    await guard.refresh(contextWith([]), pageWith([]));
    press(r, "url-4");
    for (const v of [stored[1499], part[999], kept[1499]]) expect(masked(r, v)).toBe(false);
    // A later read that does not finish has nothing of the earlier storage to keep.
    await guard.refresh(contextWith([]), pageWith(), Promise.resolve());
    press(r, "url-5");
    expect(masked(r, stored[1499])).toBe(false);
    // What the failed half found the last time comes before what the read finds now.
    const [last, now] = [values("last", 1000), values("now", 600)];
    await guard.refresh(contextWith(last), pageWith([]));
    await guard.refresh(failing, pageWith(now));
    urls = press(r, "url-6");
    expect(shown(r, now, 88)).toEqual([]);
    expect(masked(r, now[87])).toBe(false);
    expect(masked(r, last[999])).toBe(false);
    expect(shown(r, urls)).toEqual([]);
  });

  it("mask what a page wrote during a script as the reference does, and the read on top", async () => {
    const r = new Redactor();
    const wrote = values("wrote", 20_000);
    const kept = values("kept", 100);
    const page = pageWith([wrote[19_999] ?? ""]);
    await new StorageGuard(r).refresh(contextWith(kept), page, undefined, scopeWith(wrote));
    expect(shown(r, wrote, 15_904)).toEqual([]);
    expect(masked(r, wrote[15_903])).toBe(false);
    expect(shown(r, kept)).toEqual([]);
  });

  it("keep a value of the read masked after URL values, and a vault value as a vault value", async () => {
    const r = new Redactor();
    const list = values("read", 3000);
    await new StorageGuard(r).refresh(contextWith(list), undefined);
    for (const v of list.slice(1000, 2000)) r.add(v, "app password");
    const urls = values("url", 5000);
    for (const v of [list[0] ?? "", ...urls]) r.addMasked(v, "[masked]");
    expect(shown(r, urls, 904)).toEqual([]);
    expect(shown(r, list, 2488)).toEqual([]);
    expect(r.text(`x ${list[1000]} y`)).toBe("x [vault: app password] y");
  });

  it("keep a vault value the read holds as a vault value, after the read no longer finds it", async () => {
    const r = new Redactor();
    const guard = new StorageGuard(r);
    const secret = token("vault");
    r.add(secret, "app password");
    await guard.refresh(contextWith([...values("cookie", 100), secret]), undefined);
    expect(r.text(`x ${secret} y`)).toBe("x [vault: app password] y");
    await guard.refresh(contextWith(values("cookie", 100)), undefined);
    press(r, "url");
    expect(r.text(`x ${secret} y`)).toBe("x [vault: app password] y");
    // A URL holds it too, and 4,096 more values come after.
    r.addMasked(secret, "[masked]");
    press(r, "url-2");
    expect(r.text(`x ${secret} y`)).toBe("x [vault: app password] y");
    // A value of the read that becomes a vault value after it, then a read without it.
    const later = token("later");
    await guard.refresh(contextWith([later]), undefined);
    r.add(later, "app password");
    await guard.refresh(contextWith([]), undefined);
    press(r, "url-3");
    expect(r.text(`x ${later} y`)).toBe("x [vault: app password] y");
  });

  it("leave the vault values a read holds out of its newest 4,096 strings", async () => {
    const r = new Redactor();
    const [cookies, secrets] = [values("cookie", 5000), values("vault", 100)];
    for (const v of secrets) r.add(v, "app password");
    await new StorageGuard(r).refresh(contextWith([...cookies, ...secrets]), undefined);
    expect(shown(r, cookies, 904)).toEqual([]);
    expect(masked(r, cookies[903])).toBe(false);
    for (const v of secrets) expect(r.text(v)).toBe("[vault: app password]");
  });

  it("keep the URL mark of a value only the read keeps, inside a URL", async () => {
    const r = new Redactor({ markId: () => "m1" });
    const list = values("read", 600);
    await new StorageGuard(r).refresh(contextWith(list), undefined);
    press(r, "url");
    expect(r.text(`https://a.example/cb?access_token=${list[599]}`)).toBe(
      "https://a.example/cb?access_token=[masked:m1]",
    );
    expect(r.text(`sid=${list[599]}`)).toBe("sid=[masked]");
  });

  it("mask a URL value the read holds again with no read string kept on top, under the read's mark", async () => {
    const r = new Redactor({ liveValues: 0 });
    const url = token("url");
    r.addMasked(url, "[masked:u1]");
    press(r, "other", 4095);
    // The read holds it, then one new string, then it again: it goes, and comes back as the read's.
    await new StorageGuard(r).refresh(contextWith([url, token("new"), url]), undefined);
    expect(r.text(`sid=${url}`)).toBe("sid=[masked]");
  });

  it("are counted once when masked before the read, or when a read holds them twice", async () => {
    const r = new Redactor();
    const [before, cookies] = [token("before"), values("cookie", 3584)];
    r.addMasked(before, "[masked]");
    // The first cookie's value is stored too, so the read holds it twice.
    const guard = new StorageGuard(r);
    const [context, page] = [contextWith([...cookies.slice(0, 3583), before]), pageWith([cookies[0] ?? ""])];
    await guard.refresh(context, page);
    await guard.refresh(context, page);
    const urls = press(r, "url");
    expect(shown(r, [before, cookies[0] ?? "", ...cookies.slice(3073, 3583)])).toEqual([]);
    expect(shown(r, urls)).toEqual([]);
    expect(sets(r).entries.size).toBeLessThanOrEqual(4096 + 512);
  });

  it("move a value seen again behind the others, so it goes last", () => {
    const r = new Redactor();
    const seen = values("seen", 4097);
    for (const v of [...seen.slice(0, 4096), seen[0] ?? "", seen[4096] ?? ""]) r.addMasked(v, "[masked]");
    expect(masked(r, seen[0])).toBe(true);
    expect(masked(r, seen[1])).toBe(false);
  });

  it("make room from the values a later read no longer finds, oldest first, and stay bounded", async () => {
    const r = new Redactor();
    const guard = new StorageGuard(r);
    const before = values("before", 3000);
    await guard.refresh(contextWith(before), undefined);
    // The same read again takes every string from the guard's cache, and hands them all over.
    await guard.refresh(contextWith(before), undefined);
    const urls = press(r, "url");
    expect(masked(r, before[2999]), "a value read from the cache").toBe(true);
    expect(shown(r, urls)).toEqual([]);
    const rounds = Array.from({ length: 8 }, (_, k) => values(`round-${k}`, 4500));
    for (const list of rounds) await guard.refresh(contextWith(list), undefined);
    const [previous, last] = [rounds[6] ?? [], rounds[7] ?? []];
    expect(shown(r, last, 404)).toEqual([]);
    expect(masked(r, last[403]), "last read, value 403").toBe(false);
    for (const [k, list] of [...rounds.slice(0, 6), previous].entries())
      expect(shown(r, list, 404).length, `read ${k + 1}`).toBe(4096);
    expect(masked(r, before[2999])).toBe(false);
    expect(sets(r).entries.size).toBeLessThanOrEqual(4096 + 512);
  });

  it("keep, on random reads and URL values, every string the reference keeps, in its order", async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const r = new Redactor();
      const guard = new StorageGuard(r);
      const ref = new Reference();
      for (const [k, s] of sequence(seed).entries()) {
        await run(guard, r, s);
        ref.step(s);
        const at = `seed ${seed}, step ${k}`;
        expect([...sets(r).stale], at).toEqual([...ref.order]);
        const missing = [...ref.order].filter((v) => !sets(r).stale.has(v) && !sets(r).live.has(v));
        expect(missing, at).toEqual([]);
        expect(
          shown(
            r,
            [...ref.order].filter((_, i) => i % 37 === 0),
          ),
          at,
        ).toEqual([]);
        for (const [v, reads] of ref.held) {
          expect(sets(r).live.has(v) || sets(r).stale.has(v), at).toBe(false);
          expect(r.text(v), at).toBe(reads);
        }
        expect(sets(r).live.size, at).toBeLessThanOrEqual(512);
        expect(sets(r).entries.size, at).toBeLessThanOrEqual(4096 + 512 + ref.held.size);
      }
      expect(shown(r, [...ref.order]), `seed ${seed}`).toEqual([]);
    }
  }, 120_000);

  it("mask exactly what the reference masks when no read string is kept on top", async () => {
    for (let seed = 1; seed <= 6; seed++) {
      const r = new Redactor({ liveValues: 0 });
      const guard = new StorageGuard(r);
      const ref = new Reference();
      for (const [k, s] of sequence(seed).entries()) {
        await run(guard, r, s);
        ref.step(s);
        expect([...sets(r).stale], `seed ${seed}, step ${k}`).toEqual([...ref.order]);
        expect(sets(r).live.size).toBe(0);
        expect(sets(r).entries.size, `seed ${seed}, step ${k}`).toBe(ref.order.size + ref.held.size);
      }
    }
  }, 120_000);
});
