import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import { challengeNote } from "../src/host.js";
import { addIdentity } from "../src/identities.js";
import {
  needsPerson,
  readChallenges,
  readLoggedSites,
  vaultAnswersCode,
  helperAnswersCode,
  recordApiBlock,
  recordChallenge,
  reputationPath,
  reputationReport,
  summarizeChallenges,
  watchApiBlocks,
  watchChallenges,
} from "../src/reputation.js";
import { type Sandbox, sandbox, expectMode } from "./helpers/sandbox.js";

/**
 * The reputation log: one JSON line per challenge a page of an identity showed (captcha,
 * verify it's you, block), with the site's host name only. No URL path, no page content.
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const NOW = new Date("2026-11-17T16:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

describe("reputation log", () => {
  it("appends one line per challenge under the identity's state folder, mode 600", () => {
    recordChallenge("school", sb.env, { site: "mail.example.com", kind: "captcha", markers: ["captcha"] }, daysAgo(1));
    recordChallenge("school", sb.env, { site: "mail.example.com", kind: "verify", markers: ["verify it's you"] }, NOW);
    const file = reputationPath("school", sb.env);
    expect(file).toBe(join(sb.home, ".local", "state", "turno", "browser", "identities", "school", "reputation.jsonl"));
    expectMode(file, 0o600);
    expect(
      readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ).toEqual([
      { ts: daysAgo(1).toISOString(), site: "mail.example.com", kind: "captcha", markers: ["captcha"] },
      { ts: NOW.toISOString(), site: "mail.example.com", kind: "verify", markers: ["verify it's you"] },
    ]);
  });

  it("skips lines it cannot read instead of failing", () => {
    recordChallenge("school", sb.env, { site: "a.example", kind: "block", markers: ["access denied"] }, NOW);
    writeFileSync(
      reputationPath("school", sb.env),
      `not json\n${readFileSync(reputationPath("school", sb.env), "utf8")}{"ts":1}\n`,
    );
    expect(readChallenges("school", sb.env)).toEqual([
      { ts: NOW.toISOString(), site: "a.example", kind: "block", markers: ["access denied"] },
    ]);
  });

  it("counts per site and kind, with the trend of the last 7 days against the 7 before", () => {
    const at = (d: number, site: string, kind: "captcha" | "verify" | "block") => ({
      ts: daysAgo(d).toISOString(),
      site,
      kind,
      markers: [],
    });
    const sites = summarizeChallenges(
      [
        at(1, "a.example", "captcha"),
        at(2, "a.example", "captcha"),
        at(3, "a.example", "block"),
        at(9, "a.example", "captcha"),
        at(8, "b.example", "verify"),
        at(10, "b.example", "verify"),
        at(20, "c.example", "block"),
      ],
      NOW,
    );
    expect(sites).toEqual([
      {
        site: "a.example",
        total: 4,
        solved: 0,
        captcha: 3,
        verify: 0,
        block: 1,
        locked: 0,
        apiBlock: 0,
        last7d: 3,
        prev7d: 1,
        trend: "up",
        lastSeen: daysAgo(1).toISOString(),
        seenBy: [{ engine: null, browser: null, count: 4 }],
      },
      {
        site: "b.example",
        total: 2,
        solved: 0,
        captcha: 0,
        verify: 2,
        block: 0,
        locked: 0,
        apiBlock: 0,
        last7d: 0,
        prev7d: 2,
        trend: "down",
        lastSeen: daysAgo(8).toISOString(),
        seenBy: [{ engine: null, browser: null, count: 2 }],
      },
      {
        site: "c.example",
        total: 1,
        solved: 0,
        captcha: 0,
        verify: 0,
        block: 1,
        locked: 0,
        apiBlock: 0,
        last7d: 0,
        prev7d: 0,
        trend: "flat",
        lastSeen: daysAgo(20).toISOString(),
        seenBy: [{ engine: null, browser: null, count: 1 }],
      },
    ]);
  });

  it("counts a locked account, and reads it back from the log", () => {
    recordChallenge("school", sb.env, { site: "a.example", kind: "locked", markers: ["account locked"] }, daysAgo(1));
    recordChallenge("school", sb.env, { site: "a.example", kind: "block", markers: ["too many requests"] }, daysAgo(1));
    expect(readChallenges("school", sb.env).map((e) => e.kind)).toEqual(["locked", "block"]);
    expect(summarizeChallenges(readChallenges("school", sb.env), NOW)[0]).toMatchObject({
      total: 2,
      block: 1,
      locked: 1,
    });
  });

  it("reports every identity, or the ones asked for", () => {
    addIdentity("bank", sb.env);
    addIdentity("school", sb.env);
    recordChallenge("school", sb.env, { site: "a.example", kind: "captcha", markers: ["captcha"] }, daysAgo(1));
    const all = reputationReport(sb.env, undefined, NOW);
    expect(all.identities.map((i) => [i.id, i.total])).toEqual([
      ["bank", 0],
      ["school", 1],
    ]);
    expect(reputationReport(sb.env, ["school"], NOW).identities[0]).toMatchObject({
      id: "school",
      total: 1,
      sites: [{ site: "a.example", last7d: 1 }],
    });
    expect(() => reputationReport(sb.env, ["nope"], NOW)).toThrow(/identity "nope" does not exist/);
  });
});

/** A page that loads HTML at a URL, like a Playwright page for the watcher. */
class FakePage extends EventEmitter {
  constructor(
    public current: string,
    public html: string,
  ) {
    super();
  }
  url() {
    return this.current;
  }
  async content() {
    return this.html;
  }
  load(url: string, html: string) {
    this.current = url;
    this.html = html;
    this.emit("load");
  }
}

class FakeContext extends EventEmitter {
  constructor(public list: FakePage[] = []) {
    super();
  }
  pages() {
    return this.list;
  }
}

const settle = () => new Promise((r) => setTimeout(r, 10));
const CHALLENGE = "<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>";

describe("watchChallenges", () => {
  it("checks every page load, existing and new pages, and reports the site and kind only", async () => {
    const first = new FakePage("about:blank", "");
    const ctx = new FakeContext([first]);
    const seen: unknown[] = [];
    let clock = NOW.getTime();
    watchChallenges(ctx, (c) => seen.push(c), { now: () => clock });
    first.load("https://shop.example.com/cart?token=secret", CHALLENGE);
    await settle();
    const popup = new FakePage("about:blank", "");
    ctx.emit("page", popup);
    popup.load("https://mail.example.com/", "<title>Inbox</title><body>Hello</body>");
    popup.load("data:text/html,captcha", "<title>captcha</title>");
    await settle();
    expect(seen).toEqual([
      { site: "shop.example.com", kind: "captcha", markers: ["checking your browser", "just a moment"] },
    ]);

    // The same site and kind again within a minute is one event (a reload loop).
    first.load("https://shop.example.com/", CHALLENGE);
    await settle();
    expect(seen).toHaveLength(1);
    clock += 61_000;
    first.load("https://shop.example.com/", CHALLENGE);
    await settle();
    expect(seen).toHaveLength(2);
  });

  it("hands each check to onCheck, also one the log counts once, with what it found", async () => {
    const page = new FakePage("about:blank", "");
    const ctx = new FakeContext([page]);
    const seen: unknown[] = [];
    const checks: Promise<unknown>[] = [];
    watchChallenges(ctx, (c) => seen.push(c), { onCheck: (p, found) => p === page && checks.push(found) });
    page.load("https://shop.example.com/", CHALLENGE);
    page.load("https://shop.example.com/", CHALLENGE);
    page.load("https://shop.example.com/", "<title>Cart</title><body>Your cart</body>");
    const found = await Promise.all(checks);
    expect(found.map((f) => (f as { kind?: string } | undefined)?.kind)).toEqual(["captcha", "captcha", undefined]);
    expect(seen).toHaveLength(1);
  });

  it("hands a page that says the session ended to onCheck only: it is not the site stopping the browser", async () => {
    const page = new FakePage("about:blank", "");
    const ctx = new FakeContext([page]);
    const seen: unknown[] = [];
    const checks: Promise<unknown>[] = [];
    watchChallenges(ctx, (c) => seen.push(c), { onCheck: (_p, found) => checks.push(found) });
    page.load("https://portal.example.com/", "<title>Portal</title><body>Su sesión ha expirado.</body>");
    expect(await Promise.all(checks)).toEqual([
      { site: "portal.example.com", kind: "signed-out", markers: ["sesion ha expirado"] },
    ]);
    expect(seen).toEqual([]);
  });

  it("hands a page that asks for a one-time code to onCheck only: it is a step of the sign-in", async () => {
    const page = new FakePage("about:blank", "");
    const ctx = new FakeContext([page]);
    const seen: unknown[] = [];
    const checks: Promise<unknown>[] = [];
    watchChallenges(ctx, (c) => seen.push(c), { onCheck: (_p, found) => checks.push(found) });
    page.load(
      "https://portal.example.com/mfa",
      '<title>Portal</title><body><p>Ingrese el código de verificación que enviamos a su correo.</p><input name="otp"></body>',
    );
    expect(await Promise.all(checks)).toEqual([
      {
        site: "portal.example.com",
        kind: "code",
        markers: ["codigo de verificacion", "ingrese el codigo", "channel: email"],
      },
    ]);
    expect(seen).toEqual([]);
  });

  it("stops watching when asked, and survives a page that cannot be read", async () => {
    const page = new FakePage("about:blank", "");
    page.content = async () => {
      throw new Error("navigating");
    };
    const ctx = new FakeContext([page]);
    const seen: unknown[] = [];
    const stop = watchChallenges(ctx, (c) => seen.push(c));
    page.load("https://a.example/", CHALLENGE);
    await settle();
    expect(seen).toEqual([]);
    page.content = async () => CHALLENGE;
    stop();
    page.load("https://a.example/", CHALLENGE);
    await settle();
    expect(seen).toEqual([]);
  });
});

describe("who answers a challenge page", () => {
  it("calls the person for everything but a captcha a solver answers and a session that ended", () => {
    expect(needsPerson("captcha", false)).toBe(true);
    expect(needsPerson("captcha", true)).toBe(false);
    for (const kind of ["verify", "block", "locked"] as const) expect(needsPerson(kind, true)).toBe(true);
    // The agent signs in again with browser_login; the person is asked only if that fails.
    expect(needsPerson("signed-out", false)).toBe(false);
    // Only the account's owner has a one-time code, unless the vault keeps its secret (TOTP).
    expect(needsPerson("code", true)).toBe(true);
    expect(needsPerson("code", false, true)).toBe(false);
  });

  it("under consent, leaves a captcha, a check and a code page to the agent first, and a block or a lock to the person", () => {
    for (const kind of ["captcha", "verify", "code"] as const)
      expect(needsPerson(kind, false, false, true)).toBe(false);
    for (const kind of ["block", "locked"] as const) expect(needsPerson(kind, false, false, true)).toBe(true);
    const page = (kind: "captcha" | "verify" | "code" | "block" | "locked") => ({
      kind,
      site: "shop.example",
      markers: [],
    });
    const codes = { codes: true, identity: "mine" };
    expect(challengeNote(page("verify"), undefined, undefined, undefined, codes)).toMatch(
      /consented to automate their own accounts: follow the steps the page asks for/,
    );
    expect(challengeNote(page("captcha"), undefined, undefined, undefined, codes)).toMatch(
      /set mine --captcha-provider task-api --captcha-endpoint <url> --captcha-key keychain:<item>/,
    );
    expect(challengeNote(page("captcha"), "identity.json", undefined, undefined, codes)).toMatch(
      /call browser_solve_captcha/,
    );
    expect(challengeNote(page("code"), undefined, undefined, undefined, codes)).toMatch(
      /type it with browser_type\. Never type a guessed code/,
    );
    // The vault's TOTP and the code helper still come first; without code typing, the person.
    expect(challengeNote(page("code"), undefined, "vault", undefined, codes)).toMatch(/call browser_login/);
    expect(challengeNote(page("code"), undefined, undefined, undefined, { codes: false, identity: "mine" })).toMatch(
      /ask the person/,
    );
    for (const kind of ["block", "locked"] as const)
      expect(challengeNote(page(kind), undefined, undefined, undefined, codes)).not.toMatch(/consented/);
  });

  it("answers a code from the vault only for an app's code, with TOTP kept and not turned off", () => {
    const app = { kind: "code" as const, site: "login.portal.example", markers: ["channel: authenticator app"] };
    const hosts = ["portal.example"];
    expect(vaultAnswersCode(app, hosts, false)).toBe(true);
    expect(vaultAnswersCode({ ...app, markers: [] }, hosts, false)).toBe(true);
    // A code sent by email or text message is not the TOTP: the person reads it.
    expect(vaultAnswersCode({ ...app, markers: ["te enviamos un codigo", "channel: email"] }, hosts, false)).toBe(
      false,
    );
    expect(vaultAnswersCode({ ...app, markers: ["channel: sms"] }, hosts, false)).toBe(false);
    // The identity's policy turns TOTP off, or the vault has none for the site.
    expect(vaultAnswersCode(app, hosts, true)).toBe(false);
    expect(vaultAnswersCode(app, ["other.example"], false)).toBe(false);
  });

  it("answers a code through the person's helper for a site the vault keeps without a TOTP secret", () => {
    const email = { kind: "code" as const, site: "login.portal.example", markers: ["channel: email"] };
    const hosts = ["portal.example"];
    expect(helperAnswersCode(email, hosts, false, true)).toBe(true);
    expect(helperAnswersCode({ ...email, markers: ["channel: sms"] }, hosts, false, true)).toBe(true);
    // No helper, the policy turns one-time codes off, the vault has no such site, or not a code page.
    expect(helperAnswersCode(email, hosts, false, false)).toBe(false);
    expect(helperAnswersCode(email, hosts, true, true)).toBe(false);
    expect(helperAnswersCode(email, ["other.example"], false, true)).toBe(false);
    expect(helperAnswersCode({ ...email, kind: "captcha" }, hosts, false, true)).toBe(false);
  });
});

describe("api blocks", () => {
  const response = (url: string, status: number, page?: string, type = "fetch", headers = {}) => ({
    status: () => status,
    url: () => url,
    headers: () => headers,
    request: () => ({
      resourceType: () => type,
      frame: () => (page ? { page: () => ({ url: () => page }) } : assert.fail("no frame")),
    }),
  });

  it("hears a refused fetch or XHR of the page's own site only, high only with a vendor's own header (a 406 alone stays possible), its path but lowercase words as *", () => {
    const ctx = new EventEmitter();
    const seen: unknown[] = [];
    watchApiBlocks(ctx as never, { now: () => 0 }, (event, _page, fresh) => seen.push({ ...event, fresh }));
    const page = "https://www.example.com/app";
    // Tokens of letters only, digit-free hex, mixed case and dotted names are *; a lowercase name is kept.
    ctx.emit("response", response("https://api.example.com/v1/kYzQhTbRwXpLmNvQaFsDgHjK/jane.doe?token=x", 429, page));
    ctx.emit("response", response("https://api.example.com/v1/deadbeefcafebabefacefeed/Jane-Doe", 429, page, "xhr"));
    ctx.emit(
      "response",
      response("https://www.example.com/janedoe/kYzQhTbRwXp_LmNvQaFs-DgHjK/a.b.example/d", 406, page),
    );
    ctx.emit("response", response("https://www.example.com./me", 403, page, "xhr", { "cf-mitigated": "challenge" }));
    ctx.emit("response", response("https://www.example.com/me", 403, page, "fetch", { server: "AkamaiGHost" }));
    // Headers that only say who serves the site stay possible.
    for (const h of [{ "cf-ray": "1-X" }, { server: "cloudflare" }, { server: "nginx" }])
      ctx.emit(
        "response",
        response("https://www.example.com/you", 403, `${page.replace(".com", ".com.")}`, "fetch", h),
      );
    // Another site's host, a status that is no refusal, a page load, a service worker's request (no frame).
    ctx.emit("response", response("https://analytics.other.example/c", 403, page));
    ctx.emit("response", response("https://www.example.com/x", 404, page));
    ctx.emit("response", response("https://www.example.com/x", 403, page, "document"));
    ctx.emit("response", response("https://www.example.com/x", 401));
    const at = { site: "www.example.com", kind: "api-block", host: "api.example.com", confidence: "possible" };
    const me = { ...at, host: "www.example.com", path: "/me", status: 403, confidence: "high" };
    const you = { ...at, host: "www.example.com", path: "/you", status: 403, fresh: false };
    expect(seen).toEqual([
      { ...at, path: "/v1/*/*", status: 429, fresh: true },
      { ...at, path: "/v1/*/*", status: 429, fresh: false },
      { ...at, host: "www.example.com", path: "/janedoe/*/*/…", status: 406, fresh: true },
      { ...me, vendor: "cloudflare", fresh: true },
      { ...me, vendor: "akamai", fresh: false },
      { ...you, fresh: true },
      you,
      you,
    ]);
  });

  it("keeps 1,000 dedupe keys at most, the oldest going first; a page it does not hear takes none", () => {
    const ctx = new EventEmitter();
    const fresh: boolean[] = [];
    const hears = (p: { url(): string }) => p.url() === "https://example.com/";
    watchApiBlocks(ctx as never, { now: () => 0, hears }, (_e, _p, f) => fresh.push(f));
    const emit = (i: number, page = "https://example.com/") =>
      ctx.emit("response", response(`https://h${i}.example.com/x`, 403, page));
    emit(0, "https://example.com/theirs");
    for (let i = 0; i <= 1000; i++) emit(i);
    emit(0);
    emit(1000);
    expect([fresh.length, fresh[0], ...fresh.slice(-2)]).toEqual([1003, true, true, false]);
  });

  it("counts an api-block line per site, the readers of other kinds skip it, and past 1 MiB it goes first", () => {
    addIdentity("school", sb.env);
    recordChallenge("school", sb.env, { site: "a.example", kind: "block", markers: ["access denied"] }, NOW);
    const line = { site: "www.example.com", host: "api.example.com", path: "/v1", status: 429 };
    recordApiBlock("school", sb.env, { ...line, kind: "api-block", confidence: "possible" }, NOW);
    expect(readChallenges("school", sb.env).map((e) => e.site)).toEqual(["a.example"]);
    expect(readLoggedSites("school", sb.env)).toEqual(["a.example", "www.example.com"]);
    const { total, sites } = reputationReport(sb.env, ["school"], NOW).identities[0]!;
    const counts = sites.map((x) => `${x.site} ${x.block} ${x.apiBlock}`);
    expect([total, counts]).toEqual([2, ["a.example 1 0", "www.example.com 0 1"]]);
    const file = reputationPath("school", sb.env);
    writeFileSync(file, readFileSync(file, "utf8").split("\n")[1]!.concat("\n").repeat(7000), { flag: "a" });
    recordApiBlock("school", sb.env, { ...line, kind: "api-block", confidence: "possible" }, NOW);
    expect(readFileSync(file, "utf8").length).toBeLessThan(600_000);
    expect(readLoggedSites("school", sb.env)).toEqual(["a.example", "www.example.com"]);
  });
});
