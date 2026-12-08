import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { secretStore } from "turno-core/secrets";
import { addIdentity } from "../src/identities.js";
import { parsePasskeyExport, vaultImportPasskeys } from "../src/passkey-import.js";
import { readCredential, vaultAdd } from "../src/vault.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * Passkey imports from Bitwarden's JSON export and KeePassXC's passkey export. The fixtures are
 * made here with fresh test-only keys, in the shape each manager writes, so no key is committed.
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  fakeSecretStore(sb);
  addIdentity("work", sb.env);
});
afterEach(() => sb.cleanup());

const opts = () => ({ env: sb.env, store: secretStore(sb.env, "darwin")! });

const p256 = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const der = (key: ReturnType<typeof p256>) => key.export({ format: "der", type: "pkcs8" });
const GUID = "6d6f9b67-0f8e-4c39-9f0b-6a2b1d7e5c44";

/** A Bitwarden JSON export with one login holding these fido2Credentials. */
function bitwarden(credentials: Record<string, unknown>[], encrypted = false): string {
  return JSON.stringify({
    encrypted,
    folders: [],
    items: [{ type: 1, name: "GitHub", login: { username: "alice", password: "x", fido2Credentials: credentials } }],
  });
}

describe("passkey import", () => {
  it("imports a site's ES256 passkeys from a Bitwarden export, names the rest, and never quotes a key", async () => {
    await vaultAdd("work", "github", { urls: ["https://github.com/login"], username: "alice", password: "pw" }, opts());
    const key = der(p256());
    const ed = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" });
    const fido = (over: Record<string, unknown>) => ({
      credentialId: GUID,
      keyType: "public-key",
      keyAlgorithm: "ECDSA",
      keyCurve: "P-256",
      keyValue: key.toString("base64url"),
      rpId: "github.com",
      userHandle: Buffer.from("user-1").toString("base64url"),
      userName: "alice",
      counter: "4",
      rpName: "GitHub",
      userDisplayName: "Alice",
      discoverable: "true",
      creationDate: "2026-01-01T00:00:00.000Z",
      ...over,
    });
    const file = sb.write(
      "Downloads/bitwarden.json",
      bitwarden([
        fido({}),
        fido({ credentialId: "b64.AQID", keyValue: ed.toString("base64url"), userName: "bob" }),
        fido({ rpId: "gitlab.com" }),
      ]),
    );
    const done = await vaultImportPasskeys("work", "github", { file, format: "bitwarden", ...opts() });
    expect(done.stored).toEqual([{ label: "Bitwarden import (alice)", rpId: "github.com" }]);
    expect(done.skipped).toEqual([
      "github.com (bob): only ECDSA P-256 (ES256) passkeys can be used, and this one is ed25519",
    ]);
    expect(done.others).toBe(1);
    const [stored] = (await readCredential("work", "github", opts())).passkeys!;
    expect(stored).toMatchObject({
      credentialId: Buffer.from(GUID.replace(/-/g, ""), "hex").toString("base64"),
      userHandle: Buffer.from("user-1").toString("base64"),
      signCount: 4,
      discoverable: true,
      origin: "imported",
    });
    expect(stored!.privateKey === key.toString("base64")).toBe(true);

    sb.write("Downloads/encrypted.json", bitwarden([], true));
    await expect(
      vaultImportPasskeys("work", "github", {
        file: `${sb.home}/Downloads/encrypted.json`,
        format: "bitwarden",
        ...opts(),
      }),
    ).rejects.toThrow(/account-restricted Bitwarden export/);
  });

  it("reads KeePassXC's passkey export (a PEM key) as a discoverable passkey, and refuses a file that is not one without quoting it", () => {
    const key = p256();
    const [entry] = parsePasskeyExport(
      JSON.stringify({
        credentialId: Buffer.from("cred").toString("base64url"),
        privateKey: key.export({ format: "pem", type: "pkcs8" }),
        relyingParty: "github.com",
        url: "https://github.com",
        userHandle: Buffer.from("user-2").toString("base64url"),
        username: "carol",
      }),
      "keepassxc",
    );
    expect(entry?.passkey).toMatchObject({ rpId: "github.com", discoverable: true, userName: "carol", signCount: 0 });
    expect(entry!.passkey!.privateKey === der(key).toString("base64")).toBe(true);
    const secret = "not-json super-secret-text";
    let error = "";
    try {
      parsePasskeyExport(secret, "keepassxc");
    } catch (e) {
      error = String(e);
    }
    expect(error).toMatch(/not a KeePassXC passkey export/);
    expect(error).not.toContain("super-secret");
  });
});
