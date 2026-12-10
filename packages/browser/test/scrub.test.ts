import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backgroundDir } from "../src/background-state.js";
import { flowsDir } from "../src/flows.js";
import { addIdentity } from "../src/identities.js";
import { identityStateDir } from "../src/ids.js";
import { scrubIdentity } from "../src/scrub.js";
import { vaultAdd } from "../src/vault.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { expectMode, type Sandbox, sandbox } from "./helpers/sandbox.js";

/** `turno-browser scrub`: the vault's values out of the files an identity's servers already wrote. */

const CLI = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

const USERNAME = "Alice.Vault@example.com";
const PASSWORD = "Pa55:w0rd/42";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  fakeSecretStore(sb);
});
afterEach(() => sb.cleanup());

function put(path: string, content: string | Buffer): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}

describe("scrubIdentity", () => {
  it("replaces vault values in the identity's files and the folders given, and leaves the rest alone", async () => {
    addIdentity("work", sb.env);
    await vaultAdd(
      "work",
      "app",
      { urls: ["https://app.example.com/login"], username: USERNAME, password: PASSWORD },
      { env: sb.env },
    );
    const bg = backgroundDir("work", sb.env);
    const snapshot = put(
      join(bg, ".playwright-mcp", "page-1.yml"),
      `- Page URL: https://app.example.com/app?ref=${encodeURIComponent(PASSWORD)}&step=2\n- text: Welcome ${USERNAME.toLowerCase()}\n`,
    );
    const log = put(join(bg, "server.log"), `turno-browser-mcp: started\nlogin as ${USERNAME} with ${PASSWORD}\n`);
    const flow = put(join(flowsDir("work", sb.env), "auto-1.json"), JSON.stringify({ url: `/q?p=${PASSWORD}` }));
    const clean = put(join(identityStateDir("work", sb.env), "health.json"), '{"status":"ok"}\n');
    // Not text: left as it is, never rewritten.
    const binary = put(
      join(bg, "shot.png"),
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]), Buffer.from(PASSWORD)]),
    );
    // A folder an agent ran the server from, given on the command line.
    const project = join(sb.home, "project", ".playwright-mcp");
    const console = put(
      join(project, "console-1.log"),
      `[LOG] href ${encodeURIComponent(PASSWORD)}\n[LOG] next=%2Fusers%2F${encodeURIComponent(USERNAME)} {"note":"hello\\n${USERNAME}"}\n`,
    );

    const dry = await scrubIdentity("work", { env: sb.env, dirs: [project], dryRun: true });
    expect(dry.files.map((f) => [f.path, f.replaced]).sort()).toEqual(
      [
        [console, 3],
        [flow, 1],
        [log, 2],
        [snapshot, 2],
      ].sort(),
    );
    expect(readFileSync(log, "utf8")).toContain(PASSWORD);

    const done = await scrubIdentity("work", { env: sb.env, dirs: [project] });
    expect(done.files).toEqual(dry.files);
    for (const file of [snapshot, log, flow, console]) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(encodeURIComponent(PASSWORD));
      expect(text.toLowerCase()).not.toContain(USERNAME.toLowerCase());
      expect(text.toLowerCase()).not.toContain(encodeURIComponent(USERNAME).toLowerCase());
      expectMode(file, 0o600);
    }
    expect(readFileSync(snapshot, "utf8")).toContain("ref=[vault: app password]&step=2");
    expect(readFileSync(log, "utf8")).toBe(
      "turno-browser-mcp: started\nlogin as [vault: app username] with [vault: app password]\n",
    );
    expect(readFileSync(clean, "utf8")).toBe('{"status":"ok"}\n');
    expect(readFileSync(binary).includes(Buffer.from(PASSWORD))).toBe(true);
    expect(done.skipped).toContainEqual({ path: binary, reason: "not text" });

    expect((await scrubIdentity("work", { env: sb.env, dirs: [project] })).files).toEqual([]);
  });

  it("says so when the identity has no vault values to look for", async () => {
    addIdentity("empty", sb.env);
    await expect(scrubIdentity("empty", { env: sb.env })).rejects.toThrow(/no vault values/);
  });
});

describe("turno-browser scrub", () => {
  it("lists with --dry-run, then cleans, and says what it did", async () => {
    addIdentity("work", sb.env);
    await vaultAdd(
      "work",
      "app",
      { urls: ["https://app.example.com/"], username: USERNAME, password: PASSWORD },
      { env: sb.env },
    );
    const log = put(join(backgroundDir("work", sb.env), "server.log"), `at /app?ref=${encodeURIComponent(PASSWORD)}\n`);
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [CLI, "scrub", "work", ...args], {
        env: { ...sb.env, TURNO_NO_INPUT: "1" },
        encoding: "utf8",
        timeout: 30_000,
      });
    const dry = run("--dry-run");
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toMatch(/Would replace 1 vault value in 1 of \d+ files/);
    expect(dry.stdout).toContain("server.log (1)");
    expect(dry.stdout + dry.stderr).not.toContain(PASSWORD);
    expect(readFileSync(log, "utf8")).toContain(encodeURIComponent(PASSWORD));
    const done = run("--json");
    expect(done.status, done.stderr).toBe(0);
    expect(JSON.parse(done.stdout)).toMatchObject({ id: "browser:work", dryRun: false, files: [{ replaced: 1 }] });
    expect(readFileSync(log, "utf8")).toBe("at /app?ref=[vault: app password]\n");
  });
});
