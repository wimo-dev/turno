import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import module from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UsageError } from "../src/cli/io.js";
import { parseConfig } from "../src/core/config.js";
import {
  type Host,
  orcaCommand,
  probeHost,
  remoteCommand,
  resolveHost,
  runRemote,
  sshArgs,
} from "../src/core/remote.js";
import { quoteSh } from "../src/core/shquote.js";
import { FAKE_TURNO, installFakeRemote, installOlderTurno } from "./helpers/hosts.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
let host: Host;
beforeEach(() => {
  sb = sandbox();
  installFakeRemote(sb);
  host = resolveHost("devbox", parseConfig('[hosts.devbox]\nssh = "devbox"\n', "config.toml", sb.env));
});
afterEach(() => sb.cleanup());

const useFixture = (name: string): NodeJS.ProcessEnv => {
  sb.env.FAKE_SSH = name;
  return sb.env;
};

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe("sshArgs", () => {
  it("puts the fixed options first and the alias after --", () => {
    expect(sshArgs("dev", {})).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "UpdateHostKeys=no",
      "-o",
      "RemoteCommand=none",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "RequestTTY=no",
      "-n",
      "--",
      "dev",
    ]);
  });

  it("keeps the forwardings of ~/.ssh/config only for the terminal that attaches", () => {
    const tty = sshArgs("dev", { tty: true, stdin: true });
    expect(tty).not.toContain("ClearAllForwardings=yes");
    expect(tty).toContain("RemoteCommand=none");
    expect(tty).toContain("RequestTTY=force");
    expect(sshArgs("dev", { stdin: true })).toContain("ClearAllForwardings=yes");
  });
});

describe("remoteCommand", () => {
  const script = `printf '%s' ${quoteSh(`it's "q" \\ back $HOME \`x\`\nnext line ñandú 日本`)}`;

  it("hands the login shell only fixed words and base64", () => {
    expect(remoteCommand(script)).toMatch(
      /^exec \/bin\/sh -c 'eval "\$\(printf %s [A-Za-z0-9+/=]+ \| base64 -d 2>\/dev\/null \|\| printf %s [A-Za-z0-9+/=]+ \| base64 -D\)"'$/,
    );
  });

  it("runs the script unchanged when /bin/sh -c reads the string", () => {
    const out = execFileSync("/bin/sh", ["-c", remoteCommand(script)]).toString();
    expect(out).toBe(`it's "q" \\ back $HOME \`x\`\nnext line ñandú 日本`);
  });
});

describe("resolveHost", () => {
  it("refuses an unknown name and lists the known ones", () => {
    const config = parseConfig('[hosts.devbox]\n[hosts.desk]\nssh = "desk"\n', "config.toml", sb.env);
    expect(() => resolveHost("laptop", config)).toThrow(UsageError);
    expect(() => resolveHost("laptop", config)).toThrow(/devbox.*desk|desk.*devbox/);
  });
});

describe("probeHost", () => {
  it("reads home, turno and its versions from a healthy host, in one ssh with one command string", async () => {
    const probe = await probeHost(host, useFixture("healthy"), { profiles: true });
    expect(probe).toMatchObject({
      reach: "yes",
      home: join(sb.home, "remote"),
      turno: join(sb.home, "remote/.local/bin/turno"),
      turnoVersion: "9.8.7",
      browserVersion: "1.2.3",
      profiles: ["personal", "work"],
    });
    const argv = readFileSync(join(sb.home, "ssh-argv"), "utf8").trimEnd().split("\n");
    expect(argv.slice(0, -1)).toEqual(sshArgs("devbox", {}));
    expect(argv.at(-1)).toMatch(/^exec \/bin\/sh -c /);
  });

  it("ignores what the login prints before the script", async () => {
    const probe = await probeHost(host, useFixture("banner"));
    expect(probe).toMatchObject({ reach: "yes", home: join(sb.home, "remote"), turnoVersion: "9.8.7" });
  });

  it("tries the turno path cached by the last successful probe first", async () => {
    await probeHost(host, useFixture("healthy"));
    const cache = join(sb.home, ".local/state/turno/hosts/devbox.json");
    expect(JSON.parse(readFileSync(cache, "utf8"))).toEqual({ turno: join(sb.home, "remote/.local/bin/turno") });
    const other = sb.write("remote/opt/turno", FAKE_TURNO("1.0.0"), 0o755);
    sb.write(".local/state/turno/hosts/devbox.json", JSON.stringify({ turno: other }));
    expect(await probeHost(host, sb.env)).toMatchObject({ reach: "yes", turno: other, turnoVersion: "1.0.0" });
  });

  it("stops at the first authorization link and keeps it nowhere", async () => {
    const started = Date.now();
    const probe = await probeHost(host, useFixture("auth"));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(probe.reach).toBe("auth");
    expect(JSON.stringify(probe)).not.toContain("login.example.com");
    for (const file of filesUnder(join(sb.home, ".local/state"))) {
      expect(readFileSync(file, "utf8")).not.toContain("login.example.com");
    }
  });

  it.each([
    ["a link spelled with \\/", String.raw`https:\/\/example.com\/cb?code=XYZ`],
    ["a terminal escape spelled with \\u", String.raw`\u001b]0;title\u0007`],
  ])("keeps a version or a profile name that decodes from JSON to %s out of the probe", async (_what, escaped) => {
    const odd = `#!/bin/sh
case "$*" in
  "version --json") printf '%s\\n' '{"version":"${escaped}"}' ;;
  "profile list --json --no-auth-check") printf '%s\\n' '[{"name":"${escaped}"},{"name":"work"}]' ;;
esac
`;
    sb.write("remote/.local/bin/turno", odd, 0o755);
    const probe = await probeHost(host, useFixture("healthy"), { profiles: true });
    expect(probe.reach).toBe("yes");
    expect(probe).not.toHaveProperty("turnoVersion");
    expect(probe.profiles).toEqual(["work"]);
    expect(JSON.stringify(probe)).not.toMatch(/example\.com|\\u001b/);
  });

  it("reads the profiles of a turno released before --no-auth-check, and leaves profiles unknown when none can be read", async () => {
    installOlderTurno(sb);
    expect((await probeHost(host, useFixture("healthy"), { profiles: true })).profiles).toEqual(["personal", "work"]);
    installOlderTurno(sb, { noList: true });
    const probe = await probeHost(host, sb.env, { profiles: true });
    expect(probe).toMatchObject({ reach: "yes", turnoVersion: "9.8.7" });
    expect(probe).not.toHaveProperty("profiles");
  });

  it("reports an unknown or changed host key", async () => {
    expect((await probeHost(host, useFixture("key"))).reach).toBe("key");
  });

  it("reports a host where the script did not finish as down, not as missing turno", async () => {
    expect((await probeHost(host, useFixture("no-base64"))).reach).toBe("down");
  });

  it("reports a host without turno", async () => {
    expect(await probeHost(host, useFixture("no-turno"))).toMatchObject({
      reach: "no-turno",
      home: join(sb.home, "bare"),
    });
  });
});

describe("runRemote", () => {
  it("kills ssh at the local timeout and reports the host down", async () => {
    const started = Date.now();
    const result = await runRemote(host, "true", { env: useFixture("hang"), timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.reach).toBe("down");
  });

  it("resolves at the local timeout when ssh exits but a child it left keeps the pipes open", async () => {
    const started = Date.now();
    const result = await runRemote(host, "true", { env: useFixture("linger"), timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(1300);
    expect(result.reach).toBe("down");
  });

  /** The script runRemote sent, decoded from the one command string the fake ssh received. */
  const sentScript = (): string => {
    const command = readFileSync(join(sb.home, "ssh-argv"), "utf8").trimEnd().split("\n").at(-1) ?? "";
    return Buffer.from(/printf %s (\S+) \|/.exec(command)?.[1] ?? "", "base64").toString("utf8");
  };

  it.each([
    [15_000, 13],
    [3_000, 1],
  ])("bounds the remote side two seconds inside a %i ms timeout", async (timeoutMs, seconds) => {
    await runRemote(host, "true", { env: useFixture("healthy"), timeoutMs });
    const script = sentScript();
    expect(script).toContain(`sleep ${seconds} & `);
    expect(script).toMatch(/kill -KILL 0/);
  });

  it("kills everything the script started on the host when the remote bound passes", async () => {
    const started = Date.now();
    const late = join(sb.home, "remote/late");
    const script = `(sleep 2; touch ${quoteSh(late)}) </dev/null >/dev/null 2>&1 &\nsleep 3`;
    const result = await runRemote(host, script, { env: useFixture("healthy"), timeoutMs: 3000 });
    expect(Date.now() - started).toBeLessThan(2500);
    expect(result.reach).toBe("down");
    await new Promise((r) => setTimeout(r, Math.max(0, 2600 - (Date.now() - started))));
    expect(existsSync(late)).toBe(false);
  });

  it("returns the script's own exit status and the section it left open", async () => {
    const result = await runRemote(host, "turno_section a; echo hi; exit 3", { env: useFixture("healthy") });
    expect(result).toMatchObject({ reach: "yes", code: 3, sections: { a: "hi\n" } });
  });

  it("names a script that did not finish in stderr", async () => {
    const result = await runRemote(host, "true", { env: useFixture("no-base64") });
    expect(result.reach).toBe("down");
    expect(result.stderr).toMatch(/did not finish/);
  });
});

const REMOTE_TS = join(dirname(fileURLToPath(import.meta.url)), "../src/core/remote.ts");
// The child runs the TypeScript source: it needs type stripping and module.registerHooks.
const CAN_RUN_TS =
  typeof (module as { registerHooks?: unknown }).registerHooks === "function" &&
  Boolean((process.features as { typescript?: unknown }).typescript);

/** A node process that calls runRemote and waits; imports of `./x.js` load `./x.ts`. */
const CHILD = `import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (e) {
      if (specifier.startsWith(".") && specifier.endsWith(".js")) return next(specifier.slice(0, -3) + ".ts", context);
      throw e;
    }
  },
});
const { runRemote } = await import(process.env.REMOTE_TS);
await runRemote({ name: "devbox", ssh: "devbox", owner: "me" }, "true", { env: process.env, timeoutMs: 60000 });
`;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (check: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
};

describe.skipIf(!CAN_RUN_TS)("a live ssh call when turno is stopped", () => {
  let sshPid: number | undefined;
  afterEach(() => {
    if (sshPid !== undefined && alive(sshPid)) process.kill(sshPid, "SIGKILL");
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)("ends with turno on %s", async (signal, status) => {
    const script = sb.write("child.mjs", CHILD);
    const pidFile = join(sb.home, "ssh-pid");
    const child = spawn(process.execPath, [script], {
      env: { ...useFixture("wait"), REMOTE_TS, NODE_NO_WARNINGS: "1" },
      stdio: "ignore",
    });
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 10_000)).toBe(true);
    sshPid = Number(readFileSync(pidFile, "utf8").trim());
    child.kill(signal);
    expect(await exited).toBe(status);
    expect(await until(() => !alive(sshPid ?? 0), 1000)).toBe(true);
  });
});

describe("orcaCommand", () => {
  it("is orca-ide on Linux, orca elsewhere, and ORCA_CLI_COMMAND when set", () => {
    expect(orcaCommand({}, "linux")).toBe("orca-ide");
    expect(orcaCommand({}, "darwin")).toBe("orca");
    expect(orcaCommand({ ORCA_CLI_COMMAND: "/x/orca" }, "linux")).toBe("/x/orca");
  });
});
