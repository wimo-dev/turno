import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openBitwardenExport } from "../src/bitwarden-crypto.js";
import { addIdentity } from "../src/identities.js";
import { vaultExportPasskeys } from "../src/passkey-export.js";
import { vaultImportPasskeys } from "../src/passkey-import.js";
import { readSessionExport } from "../src/session-export.js";
import { seal } from "../src/sealed.js";
import {
  type PasskeyCredential,
  readCredential,
  vaultAdd,
  vaultAddPasskey,
  vaultItem,
  vaultList,
  vaultPath,
  vaultTransferIn,
  vaultTransferOut,
  vaultTransferPlan,
  vaultUpdatePasskey,
} from "../src/vault.js";
import { memorySecretStore } from "./helpers/memory-secret-store.js";
import { type Sandbox, expectMode, sandbox } from "./helpers/sandbox.js";

/**
 * Passkeys out of the vault and back in: a password manager's export read by `vault passkey
 * import`, and the vault carried in a sealed session export. Keys are made here, for the test
 * only, and every store is a memory one.
 */

const PASSWORD = "an export password long enough";
const SITE_PASSWORD = "site-password-123";

const passkey = (label: string): PasskeyCredential => ({
  credentialId: randomBytes(16).toString("base64"),
  rpId: "github.com",
  privateKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({ format: "der", type: "pkcs8" })
    .toString("base64"),
  userHandle: randomBytes(8).toString("base64"),
  discoverable: true,
  signCount: 3,
  userName: "alice",
  backup: { eligible: false, state: false },
  origin: "registered",
  label,
  created: "2026-01-01T00:00:00.000Z",
});

let sb: Sandbox;
let store: ReturnType<typeof memorySecretStore>;
beforeEach(() => {
  sb = sandbox();
  store = memorySecretStore();
  addIdentity("work", sb.env);
  addIdentity("home", sb.env);
});
afterEach(() => sb.cleanup());

const opts = () => ({ env: sb.env, store });

/** A github site in `id` with a password and these passkeys. */
async function github(id: string, passkeys: PasskeyCredential[]): Promise<void> {
  await vaultAdd(
    id,
    "github",
    { urls: ["https://github.com/login"], username: "alice", password: SITE_PASSWORD },
    opts(),
  );
  for (const p of passkeys) await vaultAddPasskey(id, "github", p, opts());
}

/** The passkeys of `id`'s github site, by credential ID: the key and the user handle. */
async function keys(id: string): Promise<Record<string, [string, string | undefined]>> {
  const stored = (await readCredential(id, "github", opts())).passkeys ?? [];
  return Object.fromEntries(stored.map((p) => [p.credentialId, [p.privateKey, p.userHandle]]));
}

describe("passkey export", () => {
  it("writes a password-protected Bitwarden export, one item per passkey, that import reads back", async () => {
    const a = passkey("turno work@laptop");
    const b = passkey("turno work@desktop");
    await github("work", [a, b]);
    const to = join(sb.home, "bitwarden.json");
    const done = await vaultExportPasskeys("work", "github", {
      which: { all: true },
      format: "bitwarden",
      to,
      password: async () => PASSWORD,
      withPassword: true,
      ...opts(),
    });
    expect(done).toMatchObject({ files: [to], revoked: [], password: true });
    expectMode(to, 0o600);
    const text = readFileSync(to, "utf8");
    expect(text).not.toContain(a.privateKey);
    const file = JSON.parse(text);
    expect(file).toMatchObject({ encrypted: true, passwordProtected: true, kdfType: 0, kdfIterations: 600_000 });
    const inner = JSON.parse(await openBitwardenExport(file, PASSWORD));
    expect(inner.items).toHaveLength(2);
    expect(
      inner.items.every(
        (i: { login: { fido2Credentials: unknown[]; password: string } }) =>
          i.login.fido2Credentials.length === 1 && i.login.password === SITE_PASSWORD,
      ),
    ).toBe(true);

    await vaultAdd("home", "github", { urls: ["https://github.com/login"], username: "alice", password: "x" }, opts());
    const imported = await vaultImportPasskeys("home", "github", {
      file: to,
      format: "bitwarden",
      password: async () => PASSWORD,
      ...opts(),
    });
    expect(imported.stored).toHaveLength(2);
    expect(await keys("home")).toEqual(await keys("work"));
    await expect(
      vaultImportPasskeys("home", "github", {
        file: to,
        format: "bitwarden",
        password: async () => "a wrong password",
        ...opts(),
      }),
    ).rejects.toThrow(/wrong password/);
  });

  it("writes KeePassXC .passkey files with mode 600 that import reads back, and never replaces one", async () => {
    const a = passkey("turno work@laptop");
    await github("work", [a]);
    const to = join(sb.home, "passkeys");
    const done = await vaultExportPasskeys("work", "github", {
      which: { label: a.label },
      format: "keepassxc",
      to,
      ...opts(),
    });
    expect(done.files).toEqual([join(to, "turno work@laptop.passkey")]);
    expectMode(done.files[0]!, 0o600);

    await vaultAdd("home", "github", { urls: ["https://github.com/login"], username: "alice", password: "x" }, opts());
    const imported = await vaultImportPasskeys("home", "github", {
      file: done.files[0]!,
      format: "keepassxc",
      ...opts(),
    });
    expect(imported.stored).toHaveLength(1);
    expect(await keys("home")).toEqual(await keys("work"));

    await expect(
      vaultExportPasskeys("work", "github", { which: { all: true }, format: "keepassxc", to, ...opts() }),
    ).rejects.toThrow(/never replaces a file/);
  });

  it("carries the vault through a sealed export into another machine's store, with the passkeys' state", async () => {
    const a = passkey("turno work@laptop");
    await github("work", [a]);
    vaultUpdatePasskey(
      "work",
      "github",
      a.credentialId,
      { signCount: 9, lastUsed: "2026-02-01T00:00:00.000Z" },
      opts(),
    );
    const { transfer, notes } = await vaultTransferOut("work", opts());
    expect(notes).toEqual({ missing: [], withoutPasskeys: [] });
    const sealed = await seal(
      {
        kind: "turno-browser-session",
        identity: "work",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        storageState: { cookies: [], origins: [] },
        vault: transfer,
      },
      PASSWORD,
    );

    // Another machine: its own HOME and its own store.
    const other = sandbox();
    const otherStore = memorySecretStore();
    try {
      addIdentity("work", other.env);
      const { payload, summary } = await readSessionExport(sealed, PASSWORD);
      expect(summary.vault).toEqual({ sites: 1, passkeys: 1 });
      const restored = await vaultTransferIn("work", (payload as { vault: typeof transfer }).vault, {
        env: other.env,
        store: otherStore,
      });
      expect(restored).toEqual({ added: ["github"], replaced: [], skipped: [], kept: [] });
      const here = await readCredential("work", "github", { env: other.env, store: otherStore });
      expect(here.password === SITE_PASSWORD && here.passkeys?.[0]?.privateKey === a.privateKey).toBe(true);
      expect(here.passkeys?.[0]).toMatchObject({ signCount: 9, lastUsed: "2026-02-01T00:00:00.000Z" });
    } finally {
      other.cleanup();
    }
  });
  it("merges a restored site by credential ID and origins, and leaves a site that would hold too many passkeys as it is", async () => {
    const shared = passkey("turno work@laptop");
    const local = passkey("turno home@desktop");
    // Covered only by an origin the export does not have.
    const gist = { ...passkey("turno home@gist"), rpId: "gist.github.com" };
    await github("work", [shared]);
    await vaultAdd(
      "home",
      "github",
      { urls: ["https://github.com/login", "https://gist.github.com"], username: "bob", password: "old" },
      opts(),
    );
    for (const p of [shared, local, gist]) await vaultAddPasskey("home", "github", p, opts());
    // Five exported and four here: nine, over the eight a site keeps.
    const many = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...passkey(`${prefix} ${i}`), rpId: "gitlab.com" }));
    const urls = ["https://gitlab.com/users/sign_in"];
    await vaultAdd("work", "gitlab", { urls, username: "alice", password: "new" }, opts());
    for (const p of many("work", 5)) await vaultAddPasskey("work", "gitlab", p, opts());
    await vaultAdd("home", "gitlab", { urls, username: "bob", password: "old" }, opts());
    for (const p of many("home", 4)) await vaultAddPasskey("home", "gitlab", p, opts());
    const before = await readCredential("home", "gitlab", opts());
    const { transfer } = await vaultTransferOut("work", opts());

    const untouched = "gitlab: kept as it is here, the merge would hold more than 8 passkeys";
    expect(await vaultTransferPlan("home", transfer, opts())).toEqual({
      added: [],
      replaced: [{ site: "github", keeps: ["turno home@desktop", "turno home@gist"] }],
      skipped: [untouched],
    });
    const done = await vaultTransferIn("home", transfer, opts());
    expect(done).toMatchObject({
      replaced: ["github"],
      skipped: [untouched],
      kept: ['github: "turno home@desktop"', 'github: "turno home@gist"'],
    });
    const here = await readCredential("home", "github", opts());
    expect(here.username === "alice" && here.password === SITE_PASSWORD).toBe(true);
    expect(here.passkeys?.map((p) => p.credentialId)).toEqual([
      shared.credentialId,
      local.credentialId,
      gist.credentialId,
    ]);
    expect((await vaultList("home", opts())).sites.find((x) => x.site === "github")?.origins).toEqual([
      "https://github.com",
      "https://gist.github.com",
    ]);
    expect(await readCredential("home", "gitlab", opts())).toEqual(before);
  });

  it("keeps this machine's passkeys when its index no longer lists the site, and leaves an item it cannot read as it is", async () => {
    await github("work", [passkey("turno work@laptop")]);
    const here = passkey("turno home@desktop");
    await github("home", [here]);
    // The index of "home" lost the site (removed after an error, or written elsewhere).
    const file = vaultPath("home", sb.env);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version: 1, sites: {} }));
    const { transfer } = await vaultTransferOut("work", opts());
    expect(await vaultTransferPlan("home", transfer, opts())).toEqual({
      added: [],
      replaced: [{ site: "github", keeps: ["turno home@desktop"] }],
      skipped: [],
    });
    expect(await vaultTransferIn("home", transfer, opts())).toMatchObject({
      replaced: ["github"],
      kept: ['github: "turno home@desktop"'],
    });
    expect((await readCredential("home", "github", opts())).passkeys?.map((p) => p.label)).toEqual([
      "turno work@laptop",
      "turno home@desktop",
    ]);
    // An item a newer version wrote stays as it is.
    await store.set(vaultItem("home", "github"), JSON.stringify({ v: 2 }));
    const note = "github: kept as it is here, this turno-browser cannot read its secret store item";
    expect((await vaultTransferPlan("home", transfer, opts())).skipped).toEqual([note]);
    expect((await vaultTransferIn("home", transfer, opts())).skipped).toEqual([note]);
    expect(await store.get(vaultItem("home", "github"))).toBe(JSON.stringify({ v: 2 }));
  });
});
