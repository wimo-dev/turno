import { type Server, createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { addIdentity, identityDir, identityExists } from "../src/identities.js";
import { type ProcTable, ensureProfileFree } from "../src/lifecycle.js";
import { seal, unseal } from "../src/sealed.js";
import {
  exportSession,
  exportStorageState,
  importSession,
  profileOrigins,
  readSessionExport,
  planSettings,
} from "../src/session-export.js";
import { chromeEnv, keychainArgs, readIdentitySettings, writeIdentitySettings } from "../src/settings.js";
import { vaultAdd } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

// unseal as a spy: each call derives the key once.
vi.mock("../src/sealed.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sealed.js")>();
  return { ...actual, unseal: vi.fn(actual.unseal) };
});

const PASS = "a long enough passphrase";
const reason = chromeUnavailable();

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

const state = (cookies = 1) => ({
  cookies: Array.from({ length: cookies }, (_, i) => ({
    name: `c${i}`,
    value: "v",
    domain: "127.0.0.1",
    path: "/",
    expires: -1,
    httpOnly: false,
    secure: false,
    sameSite: "Lax" as const,
  })),
  origins: [],
});

describe("whether the profile is free for an export, an import or clearing a site's data", () => {
  // Windows, read through a process table and a lockfile given here, so it runs on every system.
  const chrome = (dir: string): ProcTable =>
    new Map([
      [900, { pid: 900, ppid: 4444, pgid: 900, command: `chrome.exe --user-data-dir=${dir} --remote-debugging-pipe` }],
    ]);
  const windows = (table: ProcTable, locked: () => boolean, alive: boolean) => ({
    platform: "win32" as const,
    table,
    locked,
    alive: () => alive,
    selfPid: 7,
  });

  it("waits for a Chrome that has ended and still holds the lockfile, as when the MCP SDK killed its server", async () => {
    addIdentity("work", sb.env);
    const table = chrome(identityDir("work", sb.env));
    let checks = 0;
    // The lockfile goes on the fourth look, while the browser process is already gone.
    const goesAfter3 = () => ++checks <= 3;
    await expect(
      ensureProfileFree("work", sb.env, { ...windows(table, goesAfter3, false), waitMs: 5_000 }),
    ).resolves.toBeUndefined();
    expect(checks).toBeGreaterThan(3);
  });

  it("refuses a running Chrome at once, and says an ended one that never lets go is still shutting down", async () => {
    addIdentity("work", sb.env);
    const table = chrome(identityDir("work", sb.env));
    await expect(
      ensureProfileFree(
        "work",
        sb.env,
        windows(table, () => true, true),
      ),
    ).rejects.toThrow('identity "work" is in use by a running Chrome; close it first');
    await expect(
      ensureProfileFree("work", sb.env, { ...windows(table, () => true, false), waitMs: 100 }),
    ).rejects.toThrow(
      'browser identity "work" is held by a Chrome that has ended and is still shutting down (pid 900). Try again in a moment.',
    );
  });
});

describe("reading a session export", () => {
  it("enforces the expiry inside the encrypted payload", async () => {
    const payload = {
      kind: "turno-browser-session",
      identity: "work",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-11-08T00:00:00.000Z",
      storageState: state(2),
    };
    const text = await seal(payload, PASS);
    const { summary } = await readSessionExport(text, PASS, new Date("2026-11-07T23:59:00Z"));
    expect(summary).toEqual({
      identity: "work",
      createdAt: payload.createdAt,
      expiresAt: payload.expiresAt,
      cookies: 2,
      origins: 0,
      settings: false,
    });
    await expect(readSessionExport(text, PASS, new Date("2026-11-08T00:00:01Z"))).rejects.toThrow(
      /expired on 2026-11-08T00:00:00.000Z/,
    );
  }, 30_000);

  it("refuses a sealed file that is not a session", async () => {
    await expect(readSessionExport(await seal({ hello: 1 }, PASS), PASS)).rejects.toThrow(/not a session/);
  }, 30_000);

  it("refuses an expiry past 90 days before opening Chrome", async () => {
    addIdentity("work", sb.env);
    await expect(
      exportSession("work", { passphrase: PASS, expiresInMs: 91 * 24 * 3600_000, env: sb.env }),
    ).rejects.toThrow(/at most 90 days/);
    await expect(exportSession("nobody", { passphrase: PASS, env: sb.env })).rejects.toThrow(/does not exist/);
  });
});

describe("the settings an import restores", () => {
  const exported = {
    version: 13,
    timezone: "Europe/Madrid",
    locale: "es-MX",
    languages: ["es-MX", "es", "en"],
    region: "MX",
    humanize: { level: "full" },
    sharing: "tabs",
    keychain: "system",
    browser: "/opt/other/chrome",
    engine: "camoufox",
    proxy: { server: "http://proxy.example.com:8080", username: "alice", password: "keychain:proxy" },
    policy: { allowedDomains: ["example.org"] },
    created: "2026-01-01T00:00:00.000Z",
    updated: "2026-11-01T00:00:00.000Z",
  };

  it("plans each change with its old and new value, keeps created and the identity's policy, and leaves out machine keys, other engines and secret store items", () => {
    addIdentity("copy", sb.env, { cache: {}, policy: { allowedDomains: ["example.com"] } });
    const before = readIdentitySettings("copy", sb.env)!;
    const plan = planSettings(exported, before);
    expect(plan.changes).toContainEqual({ key: "locale", to: "es-MX" });
    expect(plan.changes).toContainEqual({ key: "cache", from: {} });
    expect(plan.leftOut.map((l) => l.key)).toEqual(["keychain", "browser", "engine", "proxy", "policy"]);
    expect(plan.leftOut.find((l) => l.key === "policy")?.why).toMatch(/--take-policy/);
    expect(plan.leftOut.find((l) => l.key === "engine")?.why).toMatch(/Chrome profile/);
    expect(plan.risky).toEqual(["sharing"]);
    writeIdentitySettings("copy", plan.patch, sb.env);
    const after = readIdentitySettings("copy", sb.env)!;
    expect(after).toMatchObject({
      locale: "es-MX",
      humanize: { level: "full" },
      policy: { allowedDomains: ["example.com"] },
      created: before.created,
    });
    for (const key of ["keychain", "browser", "engine", "proxy", "cache"]) expect(after, key).not.toHaveProperty(key);
    // A bundle without a policy never removes this identity's, even with --take-policy.
    const { policy: _p, ...noPolicy } = exported;
    expect(planSettings(noPolicy, after, { takePolicy: true }).patch).not.toHaveProperty("policy");
    expect(planSettings(exported, after, { takePolicy: true })).toMatchObject({
      patch: { policy: { allowedDomains: ["example.org"] } },
      risky: ["policy"],
    });
  });

  it("refuses a storage state export under a policy that disables storage", async () => {
    addIdentity("locked", sb.env, { policy: { disabled: ["storage"] } });
    await expect(exportStorageState("locked", sb.env)).rejects.toThrow(/"storage" in its policy's disabled list/);
  });

  it("leaves out only a value this release refuses, and every setting of a newer format", () => {
    const plan = planSettings({ locale: "es-MX", region: "Mexico", lastClick: false }, undefined);
    expect(plan.patch).toEqual({ locale: "es-MX", lastClick: false });
    expect(plan.leftOut).toEqual([{ key: "region", why: expect.stringMatching(/refuses it: region "Mexico"/) }]);
    expect(plan.risky).toEqual(["lastClick"]);
    // Values that show the person less of what the agent does are risky; turning them on is not.
    const seeLess = planSettings({ sidePanel: false, notify: true, cursor: "off" }, undefined);
    expect(seeLess.risky).toEqual(["sidePanel", "cursor"]);
    // Only the person turns on code typing, on each machine: an import keeps the identity's own.
    const dates = { created: "2026-11-01T00:00:00.000Z", updated: "2026-11-01T00:00:00.000Z" };
    const codes = planSettings({ typeCodes: true, consent: "full" }, dates);
    expect(codes.patch).toEqual({});
    expect(codes.leftOut).toEqual([
      { key: "typeCodes", why: expect.stringMatching(/off here: only .* --type-codes/) },
      { key: "consent", why: expect.stringMatching(/off here: only .* --consent full/) },
    ]);
    expect(planSettings({}, { ...dates, typeCodes: true, consent: "full" }).patch).toEqual({});
    const newer = planSettings({ version: 99, locale: "es-MX", created: "x" }, undefined);
    expect(newer.patch).toEqual({});
    expect(newer.leftOut).toEqual([
      { key: "locale", why: expect.stringMatching(/format 99, from a newer turno-browser/) },
    ]);
  });
});

describe("importing with a confirmed plan", () => {
  it("stops before changing anything when the plan it works out now differs from the one confirmed", async () => {
    const settings = { locale: "es-MX", created: "2026-11-01T00:00:00.000Z", updated: "2026-11-01T00:00:00.000Z" };
    const text = await seal(
      {
        kind: "turno-browser-session",
        identity: "work",
        createdAt: "2026-11-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        storageState: state(1),
        settings,
      },
      PASS,
    );
    const confirmed = planSettings({ ...settings, locale: "fr-FR" }, undefined);
    await expect(
      importSession(text, { passphrase: PASS, as: "copy", settingsPlan: confirmed, env: sb.env }),
    ).rejects.toThrow(/changed after import showed what it would change; nothing was imported/);
    expect(identityExists("copy", sb.env)).toBe(false);
  }, 30_000);

  it("takes the export it was given from readSessionExport for the same text, without deriving the key again", async () => {
    const settings = { locale: "es-MX" };
    const payload = {
      kind: "turno-browser-session",
      identity: "work",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      storageState: state(1),
      settings,
    };
    const [text, other] = [await seal(payload, PASS), await seal(payload, PASS)];
    const confirmed = planSettings({ ...settings, locale: "fr-FR" }, undefined);
    const opened = await readSessionExport(text, PASS);
    vi.mocked(unseal).mockClear();
    const changed = /changed after import showed what it would change/;
    await expect(
      importSession(text, { passphrase: PASS, as: "copy", opened, settingsPlan: confirmed, env: sb.env }),
    ).rejects.toThrow(changed);
    expect(unseal).not.toHaveBeenCalled();
    // What was read from another text, or made by hand, is not taken: the key is derived.
    for (const given of [{ ...opened }, opened])
      await expect(
        importSession(other, { passphrase: PASS, as: "copy", opened: given, settingsPlan: confirmed, env: sb.env }),
      ).rejects.toThrow(changed);
    expect(unseal).toHaveBeenCalledTimes(2);
    // The expiry is checked again.
    await expect(
      importSession(text, { passphrase: PASS, opened, now: new Date("2099-01-02T00:00:00Z"), env: sb.env }),
    ).rejects.toThrow(/expired/);
    expect(unseal).toHaveBeenCalledTimes(2);
  }, 60_000);
});

describe("the origins an export opens", () => {
  it("come from IndexedDB folders, Local Storage keys and cookie hosts, deduplicated", () => {
    sb.write("p/Default/IndexedDB/https_app.example.com_0.indexeddb.leveldb/CURRENT", "x");
    sb.write("p/Default/IndexedDB/http_127.0.0.1_51798.indexeddb.leveldb/CURRENT", "x");
    sb.write("p/Default/IndexedDB/not-an-origin/CURRENT", "x");
    sb.write(
      "p/Default/Local Storage/leveldb/000003.log",
      "\u0000META:https://mail.example.com\u0000_https://app.example.com\u0000\u0001pref",
    );
    const origins = profileOrigins(`${sb.home}/p`, [
      { domain: ".example.org", secure: true },
      { domain: "127.0.0.1", secure: false },
    ]);
    expect(origins.sort()).toEqual(
      [
        "http://127.0.0.1",
        "http://127.0.0.1:51798",
        "https://127.0.0.1",
        "https://app.example.com",
        "https://example.org",
        "https://mail.example.com",
      ].sort(),
    );
    expect(profileOrigins(`${sb.home}/missing`, [])).toEqual([]);
  });
});

describe("the keychain setting (identity.json format 3)", () => {
  it("drops the mock keychain switches only for system, and is format 3", () => {
    expect(keychainArgs(undefined)).toEqual({});
    expect(keychainArgs({ keychain: "mock" })).toEqual({});
    expect(keychainArgs({ keychain: "system" })).toEqual({
      ignoreDefaultArgs: ["--use-mock-keychain", "--password-store=basic"],
    });
    addIdentity("work", sb.env);
    const written = writeIdentitySettings("work", { keychain: "system" }, sb.env);
    expect(written.version).toBe(3);
    expect(readIdentitySettings("work", sb.env)?.keychain).toBe("system");
    expect(() => writeIdentitySettings("work", { keychain: "os" as never }, sb.env)).toThrow(/keychain must be "mock"/);
    expect(writeIdentitySettings("work", { keychain: null }, sb.env).version).toBe(1);
  });
});

/** A page on 127.0.0.1 that sets a cookie, a localStorage item and an IndexedDB record. */
async function site(): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/set") {
      res.setHeader("set-cookie", "sid=cookie-value-42; Max-Age=86400; Path=/; HttpOnly");
      res.end(`<title>set</title><script>
        localStorage.setItem("pref", "local-value-7");
        const open = indexedDB.open("app", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("kv");
        open.onsuccess = () => { const tx = open.result.transaction("kv", "readwrite"); tx.objectStore("kv").put("idb-value-9", "k"); tx.oncomplete = () => { document.title = "stored"; }; };
      </script>`);
      return;
    }
    res.end(`<title>read</title><script>
      const open = indexedDB.open("app", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("kv");
      open.onsuccess = () => { const r = open.result.transaction("kv").objectStore("kv").get("k"); r.onsuccess = () => { document.title = [localStorage.getItem("pref"), r.result].join("|"); }; };
    </script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}

describe.skipIf(reason !== undefined)(
  reason ? `session export and import on real Chrome (skipped: ${reason})` : "session export and import on real Chrome",
  () => {
    it("moves cookies, localStorage and IndexedDB to another identity, and never the vault", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      fakeSecretStore(sb);
      addIdentity("source", sb.env, { locale: "es-MX", humanize: { level: "full" } });
      writeIdentitySettings("source", { typeCodes: true, consent: "full", extensions: ["/opt/ext/one"] }, sb.env);
      await vaultAdd(
        "source",
        "local",
        { urls: [web.url], username: "vault-user-name", password: "vault-password-value" },
        { env: sb.env },
      );
      const { chromium } = await import("patchright-core");
      const { identityDir } = await import("../src/ids.js");
      const ctx = await chromium.launchPersistentContext(identityDir("source", sb.env), {
        channel: "chrome",
        headless: true,
        env: chromeEnv(sb.env),
      });
      const page = await ctx.newPage();
      await page.goto(`${web.url}/set`);
      await page.waitForFunction(() => document.title === "stored");
      await ctx.close();

      // The person's own unmasked copy, as Playwright reads it.
      const state = await exportStorageState("source", sb.env);
      expect(state.cookies.find((c) => c.name === "sid")?.value === "cookie-value-42").toBe(true);
      const { sealed, summary } = await exportSession("source", { passphrase: PASS, env: sb.env });
      expect(summary.cookies).toBeGreaterThanOrEqual(1);
      expect(summary.origins).toBe(1);
      expect(summary.settings).toBe(true);
      for (const v of ["cookie-value-42", "local-value-7", "idb-value-9", "vault-user-name", "vault-password-value"])
        expect(sealed.includes(v), "plain value in the file").toBe(false);
      const { payload } = await readSessionExport(sealed, PASS);
      const inside = JSON.stringify(payload);
      for (const key of ["typeCodes", "consent", "extensions"]) expect(payload.settings, key).not.toHaveProperty(key);
      expect(inside).toContain("cookie-value-42");
      expect(inside).toContain("local-value-7");
      expect(inside).toContain("idb-value-9");
      expect(
        inside.includes("vault-password-value") || inside.includes("vault-user-name"),
        "vault values in the export",
      ).toBe(false);

      const done = await importSession(sealed, { passphrase: PASS, as: "copy", env: sb.env });
      expect(done).toMatchObject({ identity: "copy", created: true });
      expect(done.settingsPlan?.changes.map((ch) => ch.key)).toEqual(expect.arrayContaining(["locale", "humanize"]));
      expect(readIdentitySettings("copy", sb.env)).toMatchObject({ locale: "es-MX", humanize: { level: "full" } });
      for (const key of ["typeCodes", "consent", "extensions"])
        expect(readIdentitySettings("copy", sb.env)).not.toHaveProperty(key);
      expect(identityExists("copy", sb.env)).toBe(true);
      const ctx2 = await chromium.launchPersistentContext(identityDir("copy", sb.env), {
        channel: "chrome",
        headless: true,
        env: chromeEnv(sb.env),
      });
      const cookies = await ctx2.cookies(web.url);
      expect(cookies.find((c) => c.name === "sid")?.value === "cookie-value-42").toBe(true);
      const page2 = await ctx2.newPage();
      await page2.goto(`${web.url}/read`);
      await page2.waitForFunction(() => document.title.includes("|"));
      expect(await page2.title()).toBe("local-value-7|idb-value-9");
      await ctx2.close();
    }, 120_000);
  },
);
