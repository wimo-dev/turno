import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { VaultInput } from "../../src/cli/context.js";
import { vaultCommand } from "../../src/cli/vault.js";
import { addIdentity } from "../../src/identities.js";
import { writeIdentitySettings } from "../../src/settings.js";
import { vaultAdd, vaultAddPasskey } from "../../src/vault.js";
import { fakeSecretStore } from "../helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { ctx, fakeIo, real } from "./helpers.js";

/**
 * `vault passkey export` refuses what a person did not agree to: a password it cannot ask, keys
 * in the clear, a policy that disables passkeys, and a file that is already there. The real
 * functions run on the fake secret store, with a key made for the test.
 */

const PASSWORD = "an export password long enough";

let sb: Sandbox;
beforeEach(async () => {
  sb = sandbox();
  fakeSecretStore(sb);
  addIdentity("work", sb.env);
  await vaultAdd(
    "work",
    "github",
    { urls: ["https://github.com/login"], username: "alice", password: "pw" },
    { env: sb.env },
  );
  await vaultAddPasskey(
    "work",
    "github",
    {
      credentialId: randomBytes(16).toString("base64"),
      rpId: "github.com",
      privateKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" })
        .privateKey.export({ format: "der", type: "pkcs8" })
        .toString("base64"),
      discoverable: true,
      signCount: 0,
      backup: { eligible: false, state: false },
      origin: "registered",
      label: "turno work@laptop",
      created: "2026-01-01T00:00:00.000Z",
    },
    { env: sb.env },
  );
});
afterEach(() => sb.cleanup());

async function run(args: string[], input: Partial<VaultInput> = {}, env = sb.env) {
  const vaultInput: VaultInput = {
    isTty: () => false,
    hidden: async () => PASSWORD,
    visible: async () => "",
    stdin: async () => `${PASSWORD}\n`,
    ...input,
  };
  const cmd = vaultCommand(ctx(await real(), { input: vaultInput }));
  const io = fakeIo(env);
  const result = await cmd
    .run(["passkey", "export", "work", "github", ...args], io)
    .then(String, (e: Error) => e.message);
  return { result, printed: [...io.lines, ...io.errors].join("\n") };
}

describe("vault passkey export", () => {
  it("refuses a Bitwarden export without a terminal or --password-stdin, and in an agent session", async () => {
    const to = join(sb.home, "out.json");
    const args = ["--all", "--format", "bitwarden", "--to", to];
    expect((await run(args)).result).toMatch(/--password-stdin/);
    const agent = await run(args, { isTty: () => true }, { ...sb.env, TURNO_NO_INPUT: "", CLAUDECODE: "1" });
    expect(agent.result).toMatch(/needs an answer.*--password-stdin/);
    expect(existsSync(to)).toBe(false);
  });

  it("refuses KeePassXC files without --plaintext when nobody can say yes", async () => {
    const to = join(sb.home, "passkeys");
    expect((await run(["--all", "--format", "keepassxc", "--to", to])).result).toMatch(/needs an answer.*--plaintext/);
    expect(existsSync(to)).toBe(false);
  });

  it("refuses when the identity's policy disables passkeys", async () => {
    writeIdentitySettings("work", { policy: { disabled: ["passkey"] } }, sb.env);
    const to = join(sb.home, "out.json");
    const { result } = await run(["--all", "--format", "bitwarden", "--to", to, "--password-stdin"]);
    expect(result).toMatch(/"passkey" in its policy's disabled list/);
    expect(existsSync(to)).toBe(false);
  });

  it("never replaces a file, and prints only paths and labels", async () => {
    const to = join(sb.home, "out.json");
    const first = await run(["--all", "--format", "bitwarden", "--to", to, "--password-stdin"]);
    expect(first.result).toBe("0");
    expect(first.printed).toMatch(/exported "turno work@laptop"/);
    expect(first.printed).toMatch(/delete it once imported/);
    expect(first.printed).not.toContain(PASSWORD);
    const before = readFileSync(to, "utf8");
    expect((await run(["--all", "--format", "bitwarden", "--to", to, "--password-stdin"])).result).toMatch(
      /never replaces a file/,
    );
    expect(readFileSync(to, "utf8")).toBe(before);
  });
});
