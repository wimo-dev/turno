import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { add } from "../src/cli/commands/mcp-add.js";
import { command as mcp, type SyncOptions } from "../src/cli/commands/mcp.js";
import { listJournals, undoJournal } from "../src/core/journal.js";
import { parseManifest } from "../src/core/manifest.js";
import { paths } from "../src/core/paths.js";
import { fakeIo } from "./helpers/cli.js";
import { type FakeSecretStore, fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
let keys: FakeSecretStore;
beforeEach(() => {
  sb = sandbox();
  keys = fakeSecretStore(sb);
});
afterEach(() => sb.cleanup());

const GHP = "ghp_abcdefghijklmnop1234";
const mcpFile = () => paths(sb.env).mcpFile;
const toml = () => readFileSync(mcpFile(), "utf8");

/** `turno mcp add` with turno mcp sync stubbed: each call's options are kept. */
async function run(args: string[], seed?: string) {
  if (seed !== undefined) sb.write(".config/turno/mcp.toml", seed);
  const io = fakeIo(sb.env);
  const syncs: SyncOptions[] = [];
  const code = await add(args, io, {
    sync: async (_io, opts) => {
      syncs.push(opts);
      return { changed: 1, skipped: 0 };
    },
    binOf: async () => undefined,
  });
  return { code, io, syncs, out: [...io.lines, ...io.errors].join("\n") };
}

describe("turno mcp add", () => {
  it("adds a local server after the others, prints its block and syncs in the same journal", async () => {
    const seed = '# my servers\n[server.docs]\nurl = "https://docs.example.com/mcp"\n';
    const { code, out, syncs } = await run(
      ["calc", "--env", "LEVEL=debug", "--profile", "work", "--scope", "shared", "--", "calc-mcp", "--fast"],
      seed,
    );
    expect(code).toBe(0);
    expect(toml().startsWith(seed)).toBe(true);
    expect(parseManifest(toml()).servers.calc).toMatchObject({
      kind: "stdio",
      command: "calc-mcp",
      args: ["--fast"],
      env: { LEVEL: "debug" },
      scope: "shared",
      profiles: ["work"],
    });
    expect(out).toContain("adding [server.calc] to ~/.config/turno/mcp.toml:");
    expect(out).toContain('command = "calc-mcp"');
    expect(out).toMatch(/undo with: turno undo \d{8}-\d{6}/);
    expect(syncs).toHaveLength(1);
    expect(syncs[0]!.dryRun).toBe(false);
    expect(Object.keys(syncs[0]!.manifest!.servers).sort()).toEqual(["calc", "docs"]);
    expect(syncs[0]!.journal!.used).toBe(true);
  });

  it("is taken back, synced configs included, by one turno undo", async () => {
    const seed = '[server.docs]\nurl = "https://docs.example.com/mcp"\n';
    sb.write(".config/turno/mcp.toml", seed);
    const agent = sb.write(".claude-work/.claude.json", "{}\n");
    const io = fakeIo(sb.env);
    await add(["calc", "--", "calc-mcp"], io, {
      // As turno mcp sync does: the agent config goes into the journal it is given.
      sync: async (_io, opts) => {
        opts.journal!.write(agent, '{ "mcpServers": { "calc": {} } }\n');
        return { changed: 1, skipped: 0 };
      },
    });
    const [last] = listJournals(sb.env);
    expect(last!.manifest!.command).toBe("mcp add calc");
    undoJournal(last!, sb.env);
    expect(toml()).toBe(seed);
    expect(readFileSync(agent, "utf8")).toBe("{}\n");
  });

  it("refuses a server already in mcp.toml, and with --force shows the change before replacing it", async () => {
    const seed = `# the old calc\n[server.calc]\ncommand = "old-mcp"\nenv = { GITHUB_TOKEN = "${GHP}" }\n\n# docs, keep me\n[server.docs]\nurl = "https://docs.example.com/mcp"\n`;
    await expect(run(["calc", "--", "calc-mcp"], seed)).rejects.toThrow(
      /\[server\.calc\] is already in ~\/\.config\/turno\/mcp\.toml; --force replaces it/,
    );
    expect(toml()).toBe(seed);
    const { code, out } = await run(["calc", "--force", "--", "calc-mcp"]);
    expect(code).toBe(0);
    expect(out).toContain("replacing [server.calc] in ~/.config/turno/mcp.toml:");
    expect(out).toContain('- command = "old-mcp"');
    expect(out).toContain('+ command = "calc-mcp"');
    // The diff shows the old secret's kind and last characters, never the secret.
    expect(out).toContain("ghp_****1234");
    expect(out).not.toContain(GHP);
    expect(parseManifest(toml()).servers.calc).toMatchObject({ command: "calc-mcp", env: {} });
    // The replaced server's own comment goes with it; the next server keeps its comment.
    expect(toml()).not.toContain("# the old calc");
    expect(toml()).toContain("# docs, keep me\n[server.docs]");
  });

  it("says mcp.toml was written and how to undo it when the sync fails", async () => {
    const io = fakeIo(sb.env);
    await expect(
      add(["calc", "--", "calc-mcp"], io, {
        sync: async () => {
          throw new Error("no agent config");
        },
      }),
    ).rejects.toThrow("no agent config");
    expect(io.errors.join("\n")).toMatch(
      /~\/\.config\/turno\/mcp\.toml written; sync failed: no agent config\nundo with: turno undo \d{8}-\d{6}/,
    );
    expect(parseManifest(toml()).servers.calc).toBeDefined();
  });

  it('takes headers as "Name: value" or Name=value, and never repeats a value in an error', async () => {
    const bearer = `Bearer ${GHP}==`;
    const { out } = await run([
      "api",
      "--no-sync",
      "--url",
      "https://api.example.com/mcp",
      "--header",
      `Authorization: ${bearer}`,
      "--header",
      "X-Api-Key=keychain:api-key",
    ]);
    expect(parseManifest(toml()).servers.api).toMatchObject({
      headers: { Authorization: bearer, "X-Api-Key": "keychain:api-key" },
    });
    expect(out).not.toContain(GHP);
    for (const [flag, bad] of [
      ["--header", `Bearer ${GHP}`],
      ["--header", `Bad Name: ${GHP}`],
      ["--env", `1TOKEN=${GHP}`],
      ["--env", GHP],
    ] as const) {
      const args = flag === "--header" ? ["x", "--url", "https://x.example/mcp"] : ["x", "--", "x-mcp"];
      const err = await run([...args.slice(0, 1), flag, bad, ...args.slice(1)]).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(flag === "--header" ? /use "Name: value" or Name=value/ : /use KEY=VALUE/);
      expect((err as Error).message).not.toContain(GHP);
    }
  });

  it("refuses plain http with credentials off this machine, without repeating the address", async () => {
    const err = await run(["x", "--oauth", "--url", "http://mcp.example.com/mcp?api_key=k3y-0123456789abcdef"]).catch(
      (e: Error) => e,
    );
    expect((err as Error).message).toMatch(/plain http to mcp\.example\.com: headers and OAuth tokens/);
    expect((err as Error).message).not.toContain("k3y-");
    const local = await run(["x", "--no-sync", "--oauth", "--url", "http://127.0.0.1:9000/mcp"]);
    expect(local.code).toBe(0);
    const plain = await run(["y", "--no-sync", "--url", "http://mcp.example.com/mcp"]);
    expect(plain.out).toContain("warning: --url is plain http to mcp.example.com");
  });

  it("masks a password inside a URL-shaped value", async () => {
    const { out } = await run([
      "db",
      "--no-sync",
      "--env",
      "DATABASE_URL=postgres://app:pa55w0rd-long@db/main",
      "--",
      "db-mcp",
    ]);
    expect(out).toContain("DATABASE_URL");
    expect(out).not.toContain("pa55w0rd-long");
  });

  it("with --dry-run prints the block and plans the sync with it, and writes nothing", async () => {
    const { code, out, syncs } = await run(["--dry-run", "web", "--url", "https://mcp.example.com/mcp", "--oauth"]);
    expect(code).toBe(0);
    expect(out).toContain("would add [server.web] to ~/.config/turno/mcp.toml:");
    expect(out).toContain('auth = "oauth"');
    expect(out).toContain("Nothing written (--dry-run).");
    expect(out).toContain("turno mcp login web");
    expect(syncs[0]!.dryRun).toBe(true);
    expect(syncs[0]!.manifest!.servers.web).toMatchObject({ kind: "remote", proxy: true });
    expect(existsSync(mcpFile())).toBe(false);
    expect(listJournals(sb.env)).toEqual([]);
  });

  it("keeps a literal secret with a warning, and --move-secrets stores it and writes the reference", async () => {
    const kept = await run(["gh", "--no-sync", "--env", `GITHUB_TOKEN=${GHP}`, "--", "gh-mcp"]);
    expect(kept.out).toContain("literal secrets kept in mcp.toml (gh.GITHUB_TOKEN); add --move-secrets");
    expect(kept.out).not.toContain(GHP);
    expect(kept.syncs).toEqual([]);
    const moved = await run([
      "gh",
      "--force",
      "--no-sync",
      "--move-secrets",
      "--env",
      `GITHUB_TOKEN=${GHP}`,
      "--",
      "gh-mcp",
    ]);
    expect(moved.out).toContain("moved gh.GITHUB_TOKEN to keychain:turno/gh/github-token");
    expect(moved.out).not.toContain(GHP);
    expect(toml()).not.toContain(GHP);
    expect(parseManifest(toml()).servers.gh).toMatchObject({ env: { GITHUB_TOKEN: "keychain:turno/gh/github-token" } });
    expect(keys.read("turno/gh/github-token")).toBe(GHP);

    // An item that holds another value is not replaced without --force: undo cannot bring it back.
    keys.write("turno/gh/github-token", "ghp_otherotherotherother9999");
    const again = ["gh", "--no-sync", "--move-secrets", "--env", `GITHUB_TOKEN=${GHP}`, "--", "gh-mcp"];
    await expect(run([...again], "")).rejects.toThrow(/keychain:turno\/gh\/github-token already holds another value/);
    expect(keys.read("turno/gh/github-token")).toBe("ghp_otherotherotherother9999");
    const forced = await run([...again.slice(0, 1), "--force", ...again.slice(1)]);
    expect(forced.out).toContain(
      "replacing the value of keychain:turno/gh/github-token; turno undo cannot put the old one back",
    );
    expect(keys.read("turno/gh/github-token")).toBe(GHP);
  });

  it("refuses a bad name, a missing command, and flags of the other kind of server", async () => {
    for (const [args, why] of [
      [["a b", "--", "x"], /invalid server name "a b"/],
      [["calc"], /a server needs a command after -- or --url/],
      [["calc", "--url", "https://x.example/mcp", "--", "x"], /either --url or a command/],
      [["calc", "--env", "A=1", "--url", "https://x.example/mcp"], /--env is for a command/],
      [["calc", "--oauth", "--", "x"], /--oauth is for --url/],
      [["calc", "--url", "ftp://x.example"], /--url must be an http/],
      [["calc", "--env", "A", "--", "x"], /--env \*\*\*\*: use KEY=VALUE/],
    ] as const)
      await expect(run([...args])).rejects.toThrow(why);
    expect(existsSync(mcpFile())).toBe(false);
  });

  it("leaves --help after -- to the server's command", async () => {
    const io = fakeIo(sb.env);
    expect(await mcp.run(["add", "calc", "--no-sync", "--", "calc-mcp", "--help"], io)).toBe(0);
    expect(parseManifest(toml()).servers.calc).toMatchObject({ args: ["--help"] });
  });
});
