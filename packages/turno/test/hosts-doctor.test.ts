import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli/main.js";
import { authNotice } from "../src/core/scrub.js";
import { fakeCommand, fakeIo } from "./helpers/cli.js";
import { installFakeRemote } from "./helpers/hosts.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

const CONFIG = ".config/turno/config.toml";
const LINK = "https://login.example.com/a/abc123";
const KEY_LINE = "devbox ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTests";
/** `orca environment list --json` as Orca prints it, with fake values. */
const ORCA_ENVELOPE = JSON.stringify({
  id: "req-1",
  ok: true,
  result: {
    environments: [
      {
        id: "env-1",
        name: "devbox",
        createdAt: 1700000000000,
        endpoints: [],
        lastUsedAt: 1700000000000,
        pairedDeviceId: "device-1",
        pairingRevision: 1,
        preferredEndpointId: "endpoint-1",
        runtimeId: "runtime-1",
        updatedAt: 1700000000000,
      },
    ],
  },
  _meta: { runtimeId: "runtime-0" },
});

interface JsonCheck {
  area: string;
  status: string;
  text: string;
  fix: string | null;
  auto: boolean;
  manual: string | null;
}

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  installFakeRemote(sb);
  fakeCommand(sb, "turno-browser", "echo 'turno-browser 1.2.3'");
  sb.env.ORCA_CLI_COMMAND = fakeCommand(
    sb,
    "orca-fake",
    `case "$*" in
  "--version") echo "1.4.2" ;;
  "environment list --json") echo '${ORCA_ENVELOPE}' ;;
  *) exit 2 ;;
esac`,
  );
  // This machine knows no host key, and an opener only records what it was given.
  fakeCommand(sb, "ssh-keygen", "exit 1");
  for (const opener of ["open", "xdg-open"]) fakeCommand(sb, opener, 'printf \'%s\\n\' "$@" > "$HOME/opened"');
  sb.env.DISPLAY = ":0";
  sb.env.FAKE_SSH = "healthy";
});
afterEach(() => sb.cleanup());

async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const io = fakeIo(sb.env);
  const code = await main(args, io);
  return { code, out: io.lines.join("\n"), err: io.errors.join("\n") };
}

async function checks(...args: string[]): Promise<{ code: number; checks: JsonCheck[]; out: string }> {
  const r = await run("host", "doctor", ...args, "--json");
  return { code: r.code, checks: (JSON.parse(r.out) as { checks: JsonCheck[] }).checks, out: r.out };
}

const config = () => readFileSync(join(sb.home, CONFIG), "utf8");

/** Every file turno keeps state in: journals, caches, logs. */
function stateText(): string {
  const all: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (statSync(file).isDirectory()) walk(file);
      else all.push(readFileSync(file, "utf8"));
    }
  };
  walk(join(sb.home, ".local/state"));
  return all.join("\n");
}

describe("host doctor", () => {
  it("warns when the stored home no longer matches, --fix updates it through the journal, and undo restores it", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\nhome = "/home/old"\n');
    const before = await checks("devbox");
    expect(before.code).toBe(0);
    const home = before.checks.find((c) => c.text.includes("home"));
    expect(home).toMatchObject({ area: "host devbox", status: "warn", auto: true });

    expect((await run("host", "doctor", "devbox", "--fix")).code).toBe(0);
    expect(config()).toContain(`home = "${join(sb.home, "remote")}"`);
    expect((await checks("devbox")).checks.find((c) => c.text.includes("home"))?.status).toBe("ok");

    expect((await run("undo", "last")).code).toBe(0);
    expect(config()).toContain('home = "/home/old"');
  });

  it("fails an unknown host key with the exact line another host trusts, exits 6, and never writes known_hosts", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n\n[hosts.desk]\nssh = "desk"\n');
    sb.env.FAKE_SSH_HOSTS = "devbox=key";
    sb.write(
      "remote/bin/ssh-keygen",
      `#!/bin/sh\n[ "$*" = "-F devbox" ] || exit 1\necho '# Host devbox found: line 1'\necho '${KEY_LINE}'\n`,
      0o755,
    );
    const knownHosts = sb.write(".ssh/known_hosts", "laptop ssh-ed25519 AAAAother\n");

    const r = await checks("devbox", "--fix");
    expect(r.code).toBe(6);
    const key = r.checks.find((c) => c.status === "fail");
    expect(key?.manual).toContain(KEY_LINE);
    expect(key?.manual).toContain("desk");
    expect(readFileSync(knownHosts, "utf8")).toBe("laptop ssh-ed25519 AAAAother\n");
  });

  it("says how to check the fingerprint by hand when no other host trusts the key", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n');
    sb.env.FAKE_SSH = "key";
    const r = await checks("devbox");
    expect(r.code).toBe(6);
    expect(r.checks.find((c) => c.status === "fail")?.manual).toMatch(/fingerprint/);
  });

  it.each([
    ["a wildcard", "* ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWildcardKey"],
    ["a pattern next to the name", "*.corp,devbox ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPatternKey"],
    ["a revoked key", "@revoked devbox ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIRevokedKey"],
    ["a certificate authority", "@cert-authority devbox ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaKey"],
  ])("does not offer a line another host trusts that says more than this host's key: %s", async (_what, line) => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n\n[hosts.desk]\nssh = "desk"\n');
    sb.env.FAKE_SSH_HOSTS = "devbox=key";
    sb.write("remote/bin/ssh-keygen", `#!/bin/sh\necho '${line}'\n`, 0o755);
    const manual = (await checks("devbox")).checks.find((c) => c.status === "fail")?.manual;
    expect(manual).toMatch(/fingerprint/);
    expect(manual).not.toContain(line.split(" ").at(-1));
  });

  it("warns that the host asks to authorize in a browser, exits 7, and shows the link nowhere", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n');
    sb.env.FAKE_SSH = "auth";
    for (const args of [["devbox"], ["devbox", "--json"], ["devbox", "--fix"]]) {
      const r = await run("host", "doctor", ...args);
      expect(r.code, args.join(" ")).toBe(7);
      expect(r.out + r.err).not.toContain("login.example.com");
      expect(r.out + r.err).not.toContain("abc123");
      if (args.includes("--json")) expect((JSON.parse(r.out) as { ok: boolean }).ok).toBe(false);
    }
    const r = await run("host", "doctor", "devbox");
    expect(r.out).toContain(authNotice("devbox"));
    expect(r.out).toContain("turno host doctor devbox --open");
    expect(existsSync(join(sb.home, "opened"))).toBe(false);
    expect(stateText()).not.toContain("abc123");
  });

  it("with --open hands the link to the default browser as an argument and prints it nowhere", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n');
    sb.env.FAKE_SSH = "auth";
    for (const args of [["--open"], ["--open", "--json"]]) {
      const r = await run("host", "doctor", "devbox", ...args);
      expect(r.code, args.join(" ")).toBe(7);
      expect(readFileSync(join(sb.home, "opened"), "utf8")).toBe(`${LINK}\n`);
      expect(r.out + r.err).not.toContain("abc123");
    }
    expect(stateText()).not.toContain("abc123");
  });

  it("fails a different Orca version when the host uses Orca, and warns about a different turno", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\norca = "devbox"\n');
    for (const name of ["orca", "orca-ide"]) sb.write(`remote/bin/${name}`, "#!/bin/sh\necho 1.5.0\n", 0o755);
    const r = await checks("devbox");
    expect(r.code).toBe(1);
    const failed = r.checks.filter((c) => c.status === "fail");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.text).toMatch(/Orca 1\.5\.0.*1\.4\.2/);
    expect(r.checks.find((c) => c.text.includes("turno 9.8.7"))?.status).toBe("warn");
  });

  it("warns when the secret store does not answer, within its time limit", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n');
    sb.write("remote/bin/secret-tool", "#!/bin/sh\nexec sleep 30\n", 0o755);
    const started = Date.now();
    const r = await checks("devbox");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.checks.find((c) => c.text.includes("secret store did not answer"))?.status).toBe("warn");
  }, 15_000);

  it("lists the profiles there and which have a login, never an email", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n');
    const r = await checks("devbox");
    expect(r.checks.find((c) => c.text.includes("profiles"))).toMatchObject({ status: "skip" });
    expect(r.checks.find((c) => c.text.includes("profiles"))?.text).toBe(
      "profiles on devbox: personal, work (signed in)",
    );
    expect(r.out).not.toContain("example.com");
  });

  it("shows no profile name that decodes from the host's JSON to a link or a terminal escape", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n');
    const link = String.raw`https:\/\/example.com\/cb?code=XYZ`;
    const termEscape = String.raw`\u001b]0;title\u0007`;
    sb.write(
      "remote/.local/bin/turno",
      `#!/bin/sh
case "$*" in
  "version --json") printf '%s\\n' '{"version":"${termEscape}"}' ;;
  "profile list --json") printf '%s\\n' '[{"name":"${termEscape}"},{"name":"${link}","email":"x"},{"name":"work"}]' ;;
  *) exit 5 ;;
esac
`,
      0o755,
    );
    const r = await run("host", "doctor", "devbox");
    expect(r.out).toContain("profiles on devbox: work");
    expect(r.out).toContain("turno on devbox did not say its version");
    expect(r.out).not.toContain("example.com");
    expect(r.out).not.toContain("\x1b");
  });

  it("reads mcpd as turno mcp daemon status reports it, running and down", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n');
    expect((await checks("devbox")).checks.find((c) => c.text.includes("mcpd"))).toMatchObject({
      status: "ok",
      text: "mcpd is running on devbox",
    });
    sb.write("remote/mcpd-down", "");
    expect((await checks("devbox")).checks.find((c) => c.text.includes("mcpd"))).toMatchObject({
      status: "warn",
      text: "mcpd is not running on devbox",
    });
  });

  it("says so, with exit 7, when the host asks to authorize before its details are read", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n');
    sb.env.FAKE_SSH = "auth-later";
    const r = await checks("devbox");
    expect(r.code).toBe(7);
    expect(r.checks.find((c) => c.text.includes("could not read profiles, mcpd and secret store"))?.status).toBe(
      "warn",
    );
    expect(r.out).not.toContain("abc123");
  });

  it("keeps checking the other hosts when the checks of one break", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n\n[hosts.desk]\nssh = "desk"\n');
    sb.env.FAKE_SSH_HOSTS = "devbox=key";
    // A host name no program can be given as an argument: the host key lookup throws.
    sb.env.FAKE_SSH_HOSTNAME = "bad\\000name";
    sb.write(".ssh/known_hosts", "laptop ssh-ed25519 AAAAother\n");
    const r = await checks();
    expect(r.code).toBe(1);
    expect(r.checks.find((c) => c.area === "host devbox")).toMatchObject({ status: "fail" });
    expect(r.checks.find((c) => c.area === "host desk")?.text).toBe("desk answers over SSH without prompting");
  });

  it("checks every host without a name and exits 6 when one cannot be reached, even if its probe breaks", async () => {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n\n[hosts.desk]\nssh = "desk"\n');
    sb.env.FAKE_SSH_HOSTS = "desk=no-route";
    // The turno path cache cannot be written: the probe of the host that answers throws.
    sb.write(".local/state/turno/hosts", "not a folder");
    const r = await checks();
    expect(r.code).toBe(6);
    expect(new Set(r.checks.map((c) => c.area))).toEqual(new Set(["host devbox", "host desk"]));
    expect(r.checks.filter((c) => c.status === "fail").map((c) => c.area)).toEqual(["host devbox", "host desk"]);
  });
});
