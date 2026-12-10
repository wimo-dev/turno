import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addIdentity } from "../src/identities.js";
import { resolveProxy } from "../src/network.js";
import { readCredential, vaultAdd, vaultList, vaultRemove } from "../src/vault.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The vault and the identity's keychain: references on a machine with no desktop secret store:
 * TURNO_SECRET_STORE names a secret helper, and every read and write goes through it with no
 * store passed in, the way the server and the CLI run.
 */

const HELPER = `#!/bin/sh
dir="$(dirname "$0")/items"
mkdir -p "$dir"
printf '%s\\n' "$*" >> "$(dirname "$0")/argv.log"
name=$(printf %s "$2" | sed 's#/#__#g')
case "$1" in
  get) if [ -f "$dir/$name" ]; then cat "$dir/$name"; fi ;;
  set) cat > "$dir/$name" ;;
  remove) rm -f "$dir/$name" ;;
  *) exit 2 ;;
esac
`;

let sb: Sandbox;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  sb = sandbox();
  const bin = sb.write("helper/secret-helper", HELPER, 0o755);
  env = { ...sb.env, TURNO_SECRET_STORE: `command:${bin}` };
  addIdentity("work", env);
});
afterEach(() => sb.cleanup());

describe.skipIf(process.platform === "win32")("a secret helper as the secret store", () => {
  it("keeps the vault's credentials, and the values never reach its argv", async () => {
    await vaultAdd(
      "work",
      "example",
      { urls: ["https://example.com/login"], username: "alice@example.com", password: "s3cret-Pa55" },
      { env },
    );
    expect((await vaultList("work", { env })).sites).toMatchObject([{ site: "example", stored: true }]);
    expect(await readCredential("work", "example", { env })).toMatchObject({
      username: "alice@example.com",
      password: "s3cret-Pa55",
    });
    const argv = readFileSync(join(sb.home, "helper", "argv.log"), "utf8");
    expect(argv).toContain("set turno-browser/vault/work/example");
    expect(argv).not.toContain("s3cret");
    expect(await vaultRemove("work", "example", { env })).toBe(true);
    expect(readFileSync(join(sb.home, "helper", "argv.log"), "utf8")).toContain(
      "remove turno-browser/vault/work/example",
    );
  });

  it("resolves an identity's keychain: references through it", async () => {
    sb.write("helper/items/proxy-user", "alice");
    sb.write("helper/items/proxy-pass", "pr0xy-pass\n");
    const seen: string[] = [];
    const proxy = await resolveProxy(
      { server: "http://proxy.example.com:8080", username: "keychain:proxy-user", password: "keychain:proxy-pass" },
      env,
      (value) => seen.push(value),
    );
    expect(proxy).toMatchObject({ username: "alice", password: "pr0xy-pass" });
    expect(seen).toContain("pr0xy-pass");
  });

  it("fails loudly on a helper it cannot use, instead of the system's store", async () => {
    const bad = { ...sb.env, TURNO_SECRET_STORE: "command:helper" };
    await expect(
      vaultAdd("work", "example", { urls: ["https://example.com/"], username: "a", password: "b" }, { env: bad }),
    ).rejects.toThrow(/needs the absolute path of the helper/);
  });
});
