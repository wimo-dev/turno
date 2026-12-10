import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { complete } from "../src/cli/commands/complete.js";
import { main } from "../src/cli/main.js";
import { authNotice } from "../src/core/scrub.js";
import { packageInfo } from "../src/core/version.js";
import { fakeCommand, fakeIo } from "./helpers/cli.js";
import { installFakeRemote, installOlderTurno } from "./helpers/hosts.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

const CONFIG = ".config/turno/config.toml";
/** `orca environment list --json` as Orca prints it, with fake values. */
const ORCA_ENVELOPE = JSON.stringify({
  id: "req-1",
  ok: true,
  result: {
    environments: ["devbox", "desk"].map((name, i) => ({
      id: `env-${i}`,
      name,
      createdAt: 1700000000000,
      endpoints: [],
      lastUsedAt: 1700000000000,
      pairedDeviceId: `device-${i}`,
      pairingRevision: 1,
      preferredEndpointId: `endpoint-${i}`,
      runtimeId: `runtime-${i}`,
      updatedAt: 1700000000000,
    })),
  },
  _meta: { runtimeId: "runtime-0" },
});
const ORCA = `case "$*" in
  "--version") echo "1.4.2" ;;
  "environment list --json") echo '${ORCA_ENVELOPE}' ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac`;

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  installFakeRemote(sb);
  // Everything a command may start is a fake: the local Orca and turno-browser too.
  fakeCommand(sb, "turno-browser", "echo 'turno-browser 0.17.0'");
  sb.env.ORCA_CLI_COMMAND = fakeCommand(sb, "orca-fake", ORCA);
  sb.env.FAKE_SSH = "healthy";
});
afterEach(() => sb.cleanup());

async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const io = fakeIo(sb.env);
  const code = await main(args, io);
  return { code, out: io.lines.join("\n"), err: io.errors.join("\n") };
}

const configFile = () => join(sb.home, CONFIG);
const config = (): string | undefined => (existsSync(configFile()) ? readFileSync(configFile(), "utf8") : undefined);
const sshArgv = () => join(sb.home, "ssh-argv");
const remoteHome = () => join(sb.home, "remote");

describe("host add", () => {
  it("asks the alias, writes the table with the host's own home, and undo removes it", async () => {
    const r = await run("host", "add", "devbox", "--ssh", "dev");
    expect(r.code).toBe(0);
    expect(r.out).toContain("turno 9.8.7");
    const table = config() ?? "";
    expect(table).toContain("[hosts.devbox]");
    expect(table).toContain('ssh = "dev"');
    expect(table).toContain(`home = "${remoteHome()}"`);
    const argv = readFileSync(sshArgv(), "utf8").split("\n");
    expect(argv[argv.indexOf("--") + 1]).toBe("dev");

    expect((await run("undo", "last")).code).toBe(0);
    expect(config()).toBeUndefined();
  });

  it("stops at an authorization link with exit 7 and writes nothing; --offline writes the entry without asking", async () => {
    sb.env.FAKE_SSH = "auth";
    const r = await run("host", "add", "devbox");
    expect(r.code).toBe(7);
    expect(r.err).toContain(authNotice("devbox"));
    expect(r.out + r.err).not.toContain("login.example.com");
    expect(config()).toBeUndefined();

    unlinkSync(sshArgv());
    const offline = await run("host", "add", "devbox", "--owner", "other", "--orca", "elsewhere", "--offline");
    expect(offline.code).toBe(0);
    expect(config()).toContain('ssh = "devbox"');
    expect(config()).toContain('orca = "elsewhere"');
    expect(config()).toContain('owner = "other"');
    expect(config()).not.toContain("home");
    expect(existsSync(sshArgv())).toBe(false);
  });

  it.each([
    ["key", /host key/],
    ["no-route", /Could not resolve hostname devbox/],
  ])("exits 6 and writes nothing when the host answers %s", async (fixture, why) => {
    sb.env.FAKE_SSH = fixture;
    const r = await run("host", "add", "devbox");
    expect(r.code).toBe(6);
    expect(r.err).toMatch(why);
    expect(config()).toBeUndefined();
  });

  it("writes the host and says turno is not installed when it answers without turno", async () => {
    sb.env.FAKE_SSH = "no-turno";
    const r = await run("host", "add", "devbox");
    expect(r.code).toBe(0);
    expect(r.out).toContain("turno is not installed there");
    expect(config()).toContain(`home = "${join(sb.home, "bare")}"`);
  });

  it("refuses a name or value ssh or the config would misread with exit 2, before asking anyone", async () => {
    for (const [args, why] of [
      [["local"], /this machine/],
      [["Bad_Name"], /lowercase/],
      [["devbox", "--ssh=-oProxyCommand=x"], /--ssh/],
      [["devbox", "--orca=-x"], /--orca/],
      [["devbox", "--owner", "you"], /--owner/],
    ] as const) {
      const r = await run("host", "add", ...args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err, args.join(" ")).toMatch(why);
    }
    expect((await run("host", "add", "devbox", "--ssh", "-x")).code).toBe(2);
    expect(config()).toBeUndefined();
    expect(existsSync(sshArgv())).toBe(false);
  });

  it("refuses a host that is already there, in any form, and leaves the file as it was", async () => {
    for (const [text, message] of [
      ['hosts.devbox.ssh = "dev"\n', /defined in a form turno cannot edit/],
      ['[hosts]\ndevbox = { ssh = "dev" }\n', /defined in a form turno cannot edit/],
      ['[hosts.devbox]\nssh = "dev"\n', /already/],
    ] as const) {
      sb.write(CONFIG, text);
      const r = await run("host", "add", "devbox");
      expect(r.code, text).toBe(1);
      expect(r.err, text).toMatch(message);
      expect(config()).toBe(text);
    }
    expect(existsSync(sshArgv())).toBe(false);
  });

  describe("--orca", () => {
    it("names the environments the local Orca has when the one given is not there", async () => {
      const r = await run("host", "add", "devbox", "--orca", "laptop");
      expect(r.code).toBe(1);
      expect(r.err).toContain("it has devbox, desk");
      expect(config()).toBeUndefined();
      expect(existsSync(sshArgv())).toBe(false);
    });

    it("writes orca when the environment exists, by name or by id", async () => {
      expect((await run("host", "add", "devbox", "--orca", "devbox")).code).toBe(0);
      expect(config()).toContain('orca = "devbox"');
      expect((await run("host", "add", "desk", "--orca", "env-1")).code).toBe(0);
      expect(config()).toContain('orca = "env-1"');
    });

    it("exits 1 when Orca is not installed here", async () => {
      sb.env.ORCA_CLI_COMMAND = join(sb.home, "no-orca");
      const r = await run("host", "add", "devbox", "--orca", "devbox");
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/Orca was not found/);
      expect(config()).toBeUndefined();
    });
  });
});

describe("host list", () => {
  beforeEach(() => {
    sb.write(
      CONFIG,
      '[profiles.work]\n\n[hosts.devbox]\nssh = "devbox"\n\n[hosts.desk]\nssh = "desk"\nowner = "other"\n',
    );
    sb.env.FAKE_SSH_HOSTS = "desk=key";
  });

  it("puts local first, then each host as it answered, and never shows an email", async () => {
    const r = await run("host", "list", "--json");
    expect(r.code).toBe(0);
    const rows = JSON.parse(r.out) as Record<string, unknown>[];
    expect(rows.map((row) => row.host)).toEqual(["local", "devbox", "desk"]);
    expect(rows[0]).toMatchObject({
      reach: "local",
      turno: packageInfo().version,
      browser: "0.17.0",
      orca: "1.4.2",
      profiles: ["work"],
      owner: "me",
    });
    expect(rows[1]).toMatchObject({
      reach: "yes",
      turno: "9.8.7",
      browser: "1.2.3",
      profiles: ["personal", "work"],
      owner: "me",
    });
    expect(rows[2]).toMatchObject({ reach: "key", owner: "other" });
    expect(rows[2]).not.toHaveProperty("turno");
    expect(r.out).not.toMatch(/@|example\.com/);
  });

  it("prints a table with a header, the hosts of another owner marked, and no email", async () => {
    const r = await run("host", "list");
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines[0]).toMatch(/^\s*host\s+reach\s+turno\s+turno-browser\s+orca\s+profiles$/);
    expect(lines[1]).toMatch(/^\s*local\s+local\s+\S+\s+0\.17\.0\s+1\.4\.2\s+work$/);
    expect(lines[2]).toMatch(/^\s*devbox\s+yes\s+9\.8\.7\s+1\.2\.3\s+\S+\s+personal, work$/);
    expect(lines[3]).toMatch(/^\s*desk \(other\)\s+key\s+\?/);
    expect(r.out).not.toMatch(/@|example\.com/);
  });

  it("shows no version or profile name that decodes from the host's JSON to a link or a terminal escape", async () => {
    const link = String.raw`https:\/\/example.com\/cb?code=XYZ`;
    const termEscape = String.raw`\u001b]0;title\u0007`;
    sb.write(
      "remote/.local/bin/turno",
      `#!/bin/sh
case "$*" in
  "version --json") printf '%s\\n' '{"version":"${link}"}' ;;
  "profile list --json --no-auth-check") printf '%s\\n' '[{"name":"${termEscape}"},{"name":"${link}"},{"name":"work"}]' ;;
esac
`,
      0o755,
    );
    const json = await run("host", "list", "--json");
    const devbox = (JSON.parse(json.out) as Record<string, unknown>[])[1];
    expect(devbox).not.toHaveProperty("turno");
    expect(devbox?.profiles).toEqual(["work"]);
    const table = await run("host", "list");
    for (const out of [json.out, table.out]) {
      expect(out).not.toMatch(/example\.com|\\u001b/);
      expect(out).not.toContain("\x1b");
    }
  });

  it("shows profiles it could not read as unknown, not as none", async () => {
    installOlderTurno(sb, { noList: true });
    const json = await run("host", "list", "--json");
    expect((JSON.parse(json.out) as Record<string, unknown>[])[1]).not.toHaveProperty("profiles");
    const lines = (await run("host", "list")).out.split("\n");
    expect(lines[2]).toMatch(/^\s*devbox\s+yes\s+9\.8\.7\s+1\.2\.3\s+\S+\s+\?$/);
  });

  it("asks every host at once: three slow hosts take about as long as one", async () => {
    sb.write(CONFIG, "[hosts.a]\n[hosts.b]\n[hosts.c]\n");
    sb.env.FAKE_SSH = "slow";
    const started = Date.now();
    const r = await run("host", "list", "--json");
    expect(Date.now() - started).toBeLessThan(4000);
    expect((JSON.parse(r.out) as { reach: string }[]).map((row) => row.reach)).toEqual(["local", "yes", "yes", "yes"]);
  });

  it("shows a host whose probe breaks as down and still lists the others", async () => {
    // The turno path cache cannot be written: the probe of the host that answers throws.
    sb.write(".local/state/turno/hosts", "not a folder");
    const r = await run("host", "list", "--json");
    expect(r.code).toBe(0);
    expect((JSON.parse(r.out) as { reach: string }[]).map((row) => row.reach)).toEqual(["local", "down", "key"]);
  });

  it("does not wait for a child a local program leaves holding its output", async () => {
    sb.write(CONFIG, "");
    fakeCommand(sb, "turno-browser", "echo 'turno-browser 0.17.0'; sleep 8 &");
    const started = Date.now();
    const r = await run("host", "list", "--json");
    expect(Date.now() - started).toBeLessThan(3000);
    expect((JSON.parse(r.out) as { browser?: string }[])[0]?.browser).toBe("0.17.0");
  });

  it("lists only local, with no ssh, when there are no hosts", async () => {
    sb.write(CONFIG, "");
    const json = await run("host", "list", "--json");
    expect((JSON.parse(json.out) as { host: string }[]).map((row) => row.host)).toEqual(["local"]);
    expect((await run("host", "list")).out).toContain("turno host add");
    expect(existsSync(sshArgv())).toBe(false);
  });

  it("offers exactly the fields of its JSON", async () => {
    const r = await run("host", "list", "--json=fields");
    expect(
      r.out
        .split("\n")
        .slice(1)
        .map((l) => l.trim()),
    ).toEqual(["browser", "host", "orca", "owner", "profiles", "reach", "turno"]);
  });
});

describe("host remove", () => {
  it("drops the table and the turno path cached for it, and undo puts the table back", async () => {
    await run("host", "add", "devbox");
    const cache = join(sb.home, ".local/state/turno/hosts/devbox.json");
    expect(existsSync(cache)).toBe(true);
    const before = config();

    expect((await run("host", "remove", "devbox")).code).toBe(0);
    expect(config()).not.toContain("devbox");
    expect(existsSync(cache)).toBe(false);

    expect((await run("undo", "last")).code).toBe(0);
    expect(config()).toBe(before);
  });

  it("names the hosts there are when the name is unknown (exit 2)", async () => {
    sb.write(CONFIG, '[hosts.devbox]\n[hosts.desk]\nssh = "desk"\n');
    const r = await run("host", "remove", "nope");
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/devbox, desk/);
  });

  it("refuses a host defined in a form turno cannot edit (exit 1), leaving the file as it was", async () => {
    sb.write(CONFIG, 'hosts.devbox.ssh = "dev"\n');
    const r = await run("host", "remove", "devbox");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/defined in a form turno cannot edit/);
    expect(config()).toBe('hosts.devbox.ssh = "dev"\n');
  });
});

describe("completion", () => {
  it("offers the configured hosts to host remove", async () => {
    sb.write(CONFIG, '[hosts.devbox]\n[hosts.desk]\nssh = "desk"\n');
    expect(await complete(["host", "remove", ""], sb.env)).toEqual(["devbox", "desk"]);
  });
});
