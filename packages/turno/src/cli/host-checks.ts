/**
 * What `turno host doctor` checks on each host, in the doctor `Check` shape, and the programs of
 * this machine the host commands ask (Orca, turno-browser, ssh's own config), each with a bound.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { editConfig, readConfigText } from "../core/config-edit.js";
import { isValidProfileName, loadConfig } from "../core/config.js";
import { Journal } from "../core/journal.js";
import { paths, tildify } from "../core/paths.js";
import {
  type Host,
  type HostProbe,
  orcaCommand,
  probeHost,
  resolveHost,
  runRemote,
  versionOf,
} from "../core/remote.js";
import { authNotice, scrubRemote } from "../core/scrub.js";
import { quoteSh } from "../core/shquote.js";
import { hasTable, setValue } from "../core/toml-edit.js";
import { packageInfo } from "../core/version.js";
import type { Check, Level } from "./commands/doctor.js";
import { Exit } from "./exit.js";

const LOCAL_TIMEOUT_MS = 10_000;
const MAX_LOCAL_OUTPUT = 1024 * 1024;
/** How long a local program that exited may still take to hand over what it printed. */
const EXIT_GRACE_MS = 200;
/** Seconds `secret-tool` gets on a host before the check calls the store unresponsive. */
const SECRET_SECONDS = 3;
/** The bound of the second call, which asks each profile who is signed in. */
const DETAILS_TIMEOUT_MS = 30_000;

export interface LocalRun {
  /** Set when the program could not start. */
  error?: NodeJS.ErrnoException;
  /** Its exit status; null when it was stopped at the time limit or by a signal. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run a program of this machine with no stdin and a time limit. It answers at the limit, or soon
 * after the program exits, even when a child the program left still holds its output open.
 */
export function runLocal(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = LOCAL_TIMEOUT_MS,
): Promise<LocalRun> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const settle = (run: Pick<LocalRun, "error" | "code">): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ ...run, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle({ code: null });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_LOCAL_OUTPUT) stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_LOCAL_OUTPUT) stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => settle({ error, code: null }));
    child.on("exit", (code) => {
      grace = setTimeout(() => settle({ code }), EXIT_GRACE_MS);
    });
    child.on("close", (code) => settle({ code }));
  });
}

/** The version a program of this machine prints for `--version`, when it is there and answers. */
export async function localVersion(cmd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const run = await runLocal(cmd, ["--version"], env, 5000);
  return run.error || run.code !== 0 ? undefined : versionOf(run.stdout);
}

/** The first non-empty line of `text`, scrubbed and cut: enough to say what a program complained about. */
export function firstLine(text: string): string | undefined {
  return scrubRemote(text)
    .text.split("\n")
    .find((l) => l.trim())
    ?.trim()
    .slice(0, 200);
}

/** The environments in `orca environment list --json`: the list is read from wherever the answer keeps it. */
function orcaEnvironments(stdout: string): { shown: string; names: string[] }[] | undefined {
  const find = (v: unknown, depth = 0): unknown[] | undefined => {
    if (Array.isArray(v)) return v;
    if (typeof v !== "object" || v === null || depth > 3) return undefined;
    for (const key of ["environments", "result", "items", "data"]) {
      const found = find((v as Record<string, unknown>)[key], depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  let list: unknown[] | undefined;
  try {
    list = find(JSON.parse(stdout));
  } catch {
    return undefined;
  }
  return list?.flatMap((e) => {
    const o = typeof e === "object" && e !== null ? (e as Record<string, unknown>) : { name: e };
    const names = [o.name, o.id].filter((n): n is string => typeof n === "string" && n !== "");
    return names.length ? [{ shown: names[0]!, names }] : [];
  });
}

/** What is wrong with the environment `name` in this machine's Orca (by name or id), or undefined when it is there. */
export async function orcaEnvironmentProblem(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const cmd = orcaCommand(env);
  const run = await runLocal(cmd, ["environment", "list", "--json"], env);
  if (run.error?.code === "ENOENT")
    return `Orca was not found (${cmd}); install Orca or set ORCA_CLI_COMMAND to its executable`;
  if (run.error) return `${cmd} cannot run: ${run.error.message}`;
  if (run.code !== 0) {
    const why = firstLine(run.stderr);
    return `${cmd} environment list ${run.code === null ? "did not answer in time" : `failed (exit ${run.code})`}${why ? `: ${why}` : ""}`;
  }
  const environments = orcaEnvironments(run.stdout);
  if (!environments) return `could not read the list of environments from ${cmd} environment list --json`;
  if (environments.some((e) => e.names.includes(name))) return undefined;
  return `Orca has no environment named "${name}"; it has ${environments.length ? environments.map((e) => e.shown).join(", ") : "none"}`;
}

/** `probeHost` that never rejects: a probe that breaks is a host that did not answer, with what broke. */
export async function safeProbe(
  host: Host,
  env: NodeJS.ProcessEnv,
  o: { profiles?: boolean } = {},
): Promise<HostProbe> {
  try {
    return await probeHost(host, env, o);
  } catch (e) {
    const detail = firstLine(e instanceof Error ? e.message : String(e));
    return { reach: "down", ...(detail ? { detail } : {}) };
  }
}

/** The exit status a check asks for beyond fail: 6 for a host turno cannot reach, 7 for one that asks to authorize. */
const EXIT_OF = new WeakMap<Check, number>();

/** `turno host doctor`'s status: 6 when a host cannot be reached, else 7 when one asks to authorize, else 1 on a failure. */
export function hostExit(checks: readonly Check[]): number {
  const codes = new Set(checks.map((c) => EXIT_OF.get(c)));
  if (codes.has(Exit.hostUnreachable)) return Exit.hostUnreachable;
  if (codes.has(Exit.hostAuth)) return Exit.hostAuth;
  return checks.some((c) => c.level === "fail") ? Exit.failure : Exit.ok;
}

/** A known_hosts line: an optional marker, the host names, the key type and the key. */
const KNOWN_HOSTS_LINE = /^(?:@[\w-]+\s+)?\S+\s+(?:ssh|ecdsa|sk)-[\w@.-]+\s+[A-Za-z0-9+/]+={0,3}(?:\s.*)?$/;

/**
 * Whether the host field of a known_hosts line is for `name` itself: hashed (it was found by that
 * name), or a list of names that holds it. A pattern such as `*` trusts more than this host.
 */
function namesHost(line: string, name: string): boolean {
  const field = line.replace(/^@[\w-]+\s+/, "").split(/\s/, 1)[0] ?? "";
  return field.startsWith("|1|") || field.split(",").includes(name);
}

/** The name ssh looks a host key up by (`ssh -G`: HostKeyAlias, else HostName with its port) and the files it reads. */
async function keyLookup(host: Host, env: NodeJS.ProcessEnv): Promise<{ name: string; files: string[] }> {
  const run = await runLocal("ssh", ["-G", "--", host.ssh], env, 5000);
  const conf = new Map<string, string>();
  if (!run.error && run.code === 0) {
    for (const line of run.stdout.split("\n")) {
      const at = line.indexOf(" ");
      if (at > 0) conf.set(line.slice(0, at).toLowerCase(), line.slice(at + 1).trim());
    }
  }
  const hostname = conf.get("hostname") || host.ssh;
  const port = conf.get("port") || "22";
  const name = conf.get("hostkeyalias") || (port === "22" ? hostname : `[${hostname}]:${port}`);
  const home = env.HOME ?? "";
  const files = [conf.get("userknownhostsfile") || "~/.ssh/known_hosts", conf.get("globalknownhostsfile") || ""]
    .flatMap((v) => v.split(/\s+/))
    .filter(Boolean)
    .map((f) => (f.startsWith("~/") ? `${home}${f.slice(1)}` : f));
  return { name, files };
}

/** Whether a known_hosts file of this machine has a key for `name` (`ssh-keygen -F`, which reads hashed lines too). */
async function knownHere(name: string, files: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  for (const file of files.filter((f) => existsSync(f))) {
    const run = await runLocal("ssh-keygen", ["-F", name, "-f", file], env, 5000);
    if (!run.error && run.code === 0 && run.stdout.split("\n").some((l) => KNOWN_HOSTS_LINE.test(l.trim())))
      return true;
  }
  return false;
}

/** The first other configured host, in config order, that trusts a key for `name`, and its line. */
async function trustedElsewhere(
  host: Host,
  name: string,
  env: NodeJS.ProcessEnv,
): Promise<{ other: string; line: string } | undefined> {
  const config = loadConfig(env);
  const others = Object.keys(config.hosts)
    .filter((n) => n !== host.name)
    .map((n) => resolveHost(n, config));
  const script = `turno_section key; ssh-keygen -F ${quoteSh(name)} 2>/dev/null\n`;
  const found = await Promise.all(
    others.map(async (other) => {
      try {
        const r = await runRemote(other, script, { env, timeoutMs: 10_000 });
        if (r.reach !== "yes") return undefined;
        const line = r.sections.key
          ?.split("\n")
          .map((l) => l.trim())
          .find((l) => KNOWN_HOSTS_LINE.test(l) && namesHost(l, name));
        return line ? { other: other.name, line } : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return found.find(Boolean);
}

/** The failed host key check: changed here, or unknown here with the line another host trusts, or how to check it by hand. */
async function keyCheck(host: Host, env: NodeJS.ProcessEnv, area: string): Promise<Check> {
  const { name, files } = await keyLookup(host, env);
  if (await knownHere(name, files, env))
    return {
      area,
      level: "fail",
      text: `the host key of ${host.name} (${name}) does not match the one known here`,
      manual: `the host may have been reinstalled, or something is in between: confirm its fingerprint with whoever runs it before you change anything (ssh-keygen -F ${quoteSh(name)} shows the key known here)`,
    };
  const text = `the host key of ${host.name} (${name}) is not known here`;
  const file = tildify(files[0] ?? `${env.HOME ?? ""}/.ssh/known_hosts`, env);
  const trusted = await trustedElsewhere(host, name, env);
  if (trusted)
    return {
      area,
      level: "fail",
      text,
      manual: `${trusted.other} already trusts a key for ${name}; after checking its fingerprint, add the same line here: printf '%s\\n' ${quoteSh(trusted.line)} >> ${file}`,
    };
  return {
    area,
    level: "fail",
    text,
    manual: `no configured host trusts it yet. Compare the fingerprint ssh shows with the one the host prints on its own console (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub), then accept it with: ssh -o StrictHostKeyChecking=ask ${host.ssh}`,
  };
}

/**
 * Hand an authorization link to this machine's default browser, as `turno open` would, and say
 * what happened. The link is only ever an argument: never in the returned text, an error or output.
 */
async function openLink(url: string, env: NodeJS.ProcessEnv, name: string): Promise<string> {
  const again = `then run turno host doctor ${name} again`;
  const { isOpenableUrl, openInvocation, openerEnv } = await import("./commands/open.js");
  if (!isOpenableUrl(url)) return `the link ${name} sent is not a web link, so it was not opened`;
  let inv: ReturnType<typeof openInvocation>;
  try {
    inv = openInvocation(undefined, url, env);
  } catch {
    return "this machine has nothing to open links with (open on macOS, xdg-open on Linux)";
  }
  if ("print" in inv)
    return `there is no display here to open it; authorize the connection from a computer with a browser, ${again}`;
  const opened = `opened the link in the default browser here; authorize the connection there, ${again}`;
  const { command, args, detach } = inv;
  return new Promise((resolve) => {
    // No output of the opener reaches turno's: a refusing opener may echo what it was given.
    const child = spawn(command, args, { stdio: "ignore", env: openerEnv(inv, env), detached: Boolean(detach) });
    child.on("error", (e: NodeJS.ErrnoException) => resolve(`${command} could not start (${e.code ?? "error"})`));
    if (detach)
      child.on("spawn", () => {
        child.unref();
        resolve(opened);
      });
    else {
      // The opener hands the link over and exits; one that hangs does not hold up the doctor.
      const timer = setTimeout(() => {
        child.unref();
        resolve(`${command} did not finish; the link may still open, ${again}`);
      }, LOCAL_TIMEOUT_MS);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? opened : `${command} could not open it (exit ${code ?? "signal"})`);
      });
    }
  });
}

/** Ask `host` again only to catch its authorization link, and open it here. */
async function openAuthLink(host: Host, env: NodeJS.ProcessEnv): Promise<string> {
  let opening: Promise<string> | undefined;
  await runRemote(host, ":", {
    env,
    onAuthUrl: (url) => {
      opening ??= openLink(url, env, host.name);
    },
  });
  return opening ? await opening : `no link came this time; run turno host doctor ${host.name} again`;
}

/** What only the doctor asks a host that answers: every profile and its login, mcpd, and the secret store. */
function detailsScript(): string {
  return `turno_find
turno_section os; uname -s
if [ -n "$TURNO" ]; then
  turno_section profiles; "$TURNO" profile list --json 2>/dev/null
  turno_section mcpd; "$TURNO" mcp daemon status --json >/dev/null 2>&1; printf 'turno:rc %s\n' "$?"
fi
if command -v secret-tool >/dev/null 2>&1; then
  turno_section secret
  secret-tool lookup service turno account turno-host-doctor </dev/null 2>&1 >/dev/null &
  turno_st=$!
  (sleep ${SECRET_SECONDS}; kill -KILL $turno_st) </dev/null >/dev/null 2>&1 &
  turno_k=$!
  wait $turno_st
  turno_rc=$?
  kill $turno_k 2>/dev/null
  printf '\\nturno:rc %s\\n' "$turno_rc"
fi
`;
}

function parseJson(text: string | undefined): unknown {
  try {
    return text?.trim() ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

/** The profiles, mcpd and secret store rows of a host that answered with turno. */
async function detailChecks(host: Host, env: NodeJS.ProcessEnv, area: string): Promise<Check[]> {
  const r = await runRemote(host, detailsScript(), { env, timeoutMs: DETAILS_TIMEOUT_MS });
  if (r.reach !== "yes") {
    const why = {
      auth: authNotice(host.name),
      key: "its host key was not accepted",
      down: "it did not answer",
      "no-turno": "turno was not found there",
    }[r.reach];
    const check: Check = {
      area,
      level: "warn",
      text: `could not read profiles, mcpd and secret store on ${host.name}: ${why}`,
      ...(r.reach === "auth" ? { hint: `turno host doctor ${host.name} --open` } : {}),
    };
    if (r.reach === "auth") EXIT_OF.set(check, Exit.hostAuth);
    return [check];
  }
  const out: Check[] = [];
  const add = (level: Level, text: string, extra: Partial<Check> = {}) => out.push({ area, level, text, ...extra });

  const list = parseJson(r.sections.profiles);
  if (Array.isArray(list)) {
    const rows = list.flatMap((p: unknown) => {
      const o = typeof p === "object" && p !== null ? (p as Record<string, unknown>) : {};
      if (typeof o.name !== "string" || !isValidProfileName(o.name)) return [];
      // Whether there is a login, never whose: the email itself is not kept.
      return [typeof o.email === "string" && o.email !== "" ? `${o.name} (signed in)` : o.name];
    });
    add("info", rows.length ? `profiles on ${host.name}: ${rows.join(", ")}` : `no profiles on ${host.name} yet`);
  } else add("info", `the profiles on ${host.name} could not be read`);

  // `turno mcp daemon status` exits 0 when mcpd answers and 5 (gateway_down) when it does not.
  const mcpd = /turno:rc (\d+)/.exec(r.sections.mcpd ?? "")?.[1];
  if (mcpd === String(Exit.ok)) add("ok", `mcpd is running on ${host.name}`);
  else if (mcpd === String(Exit.gatewayDown))
    add("warn", `mcpd is not running on ${host.name}`, {
      manual: `start it there: turno mcp daemon start (on ${host.name})`,
    });
  else
    add("warn", `mcpd on ${host.name} did not say whether it runs`, {
      manual: `run turno mcp daemon status on ${host.name}`,
    });

  const secret = r.sections.secret;
  if (secret !== undefined) {
    const rc = /turno:rc (\d+)\s*$/.exec(secret)?.[1];
    const why = firstLine(secret.replace(/turno:rc \d+\s*$/, ""));
    if (rc === "137")
      add(
        "warn",
        `the secret store did not answer on ${host.name} within ${SECRET_SECONDS}s (a locked keyring waits)`,
        {
          manual: `unlock the keyring on ${host.name} (sign in there once), or write env:NAME in place of keychain: references`,
        },
      );
    else if (why || (rc !== "0" && rc !== "1"))
      add("warn", `the secret store on ${host.name} did not open${why ? `: ${why}` : ""}`, {
        manual: `check secret-tool on ${host.name}, or write env:NAME in place of keychain: references`,
      });
    else add("ok", `the secret store opens on ${host.name}`);
  } else if (r.sections.os?.trim() === "Linux")
    add("info", `no secret-tool on ${host.name}, so keychain: references cannot resolve there`, {
      manual: `install secret-tool (libsecret) on ${host.name} to use keychain: references`,
    });
  return out;
}

/** The home row: ok when config.toml has the home the host reports, else a warning with the one safe fix. */
function homeCheck(host: Host, probe: HostProbe, env: NodeJS.ProcessEnv, area: string): Check | undefined {
  const home = probe.home && /^\/[^\r\n]*$/.test(probe.home) ? probe.home : undefined;
  if (!home) return undefined;
  if (home === host.home) return { area, level: "ok", text: `home on ${host.name} matches config.toml (${home})` };
  const table = `hosts.${host.name}`;
  const file = tildify(paths(env).configFile, env);
  const text = `home on ${host.name} is ${home}; config.toml has ${host.home ?? "none"}`;
  if (!hasTable(readConfigText(env), table))
    return {
      area,
      level: "warn",
      text,
      manual: `set home = "${home}" under [${table}] in ${file} (turno config edit)`,
    };
  return {
    area,
    level: "warn",
    text,
    fix: {
      label: `turno host doctor ${host.name} --fix`,
      run: (io) => {
        const journal = new Journal(io.env, `host doctor ${host.name} --fix`);
        editConfig(io.env, journal, (t) => setValue(t, table, "home", home));
        io.out(`~ ${table}.home = "${home}" in ${file}`);
        const hint = journal.hint();
        if (hint) io.out(hint);
      },
    },
  };
}

/** turno-browser here and there: a row only when at least one side has it. */
function browserCheck(host: Host, probe: HostProbe, local: string | undefined, area: string): Check | undefined {
  const there = probe.browserVersion;
  if (!there && !local) return undefined;
  if (!there) return { area, level: "info", text: `turno-browser is not installed on ${host.name}` };
  if (!local) return { area, level: "info", text: `turno-browser ${there} on ${host.name}, none here` };
  if (there === local) return { area, level: "ok", text: `turno-browser ${there} on ${host.name}, the same as here` };
  return {
    area,
    level: "warn",
    text: `turno-browser ${there} on ${host.name}, ${local} here`,
    manual: "install the same version on both: npm install --global turno-browser@latest on the one behind",
  };
}

/** The Orca rows of a host that uses Orca: its environment here, and the same Orca version on both sides. */
async function orcaChecks(host: Host & { orca: string }, probe: HostProbe, env: NodeJS.ProcessEnv, area: string) {
  const out: Check[] = [];
  const problem = await orcaEnvironmentProblem(host.orca, env);
  if (problem)
    out.push({
      area,
      level: "fail",
      text: `Orca environment ${host.orca} of ${host.name}: ${problem}`,
      manual: `pair ${host.name} in Orca, or set orca under [hosts.${host.name}] to an environment Orca lists`,
    });
  const local = await localVersion(orcaCommand(env), env);
  const there = probe.orcaVersion;
  if (!there)
    out.push({
      area,
      level: "fail",
      text: `Orca is not installed on ${host.name}`,
      manual: `install Orca on ${host.name}`,
    });
  else if (!local) out.push({ area, level: "fail", text: "Orca is not installed here", manual: "install Orca here" });
  else if (there !== local)
    out.push({
      area,
      level: "fail",
      text: `Orca ${there} on ${host.name}, ${local} here; Orca only talks to the same version`,
      manual: "install the same Orca version on both",
    });
  else out.push({ area, level: "ok", text: `Orca ${there} on ${host.name}, the same as here` });
  return out;
}

/** `hostChecks` that never rejects: checks that break are one failed row, and the other hosts go on. */
export async function safeHostChecks(host: Host, env: NodeJS.ProcessEnv, o: { open?: boolean } = {}): Promise<Check[]> {
  try {
    return await hostChecks(host, env, o);
  } catch (e) {
    const why = firstLine(e instanceof Error ? e.message : String(e));
    return [
      { area: `host ${host.name}`, level: "fail", text: `the checks of ${host.name} stopped${why ? `: ${why}` : ""}` },
    ];
  }
}

/**
 * Every check of one host, as `turno host doctor` shows them. A host that cannot be reached, whose
 * key is unknown or that asks to authorize gets that one row. With `open`, the authorization link
 * is opened in the default browser here and shown nowhere. All remote calls are done when this
 * returns.
 */
export async function hostChecks(host: Host, env: NodeJS.ProcessEnv, o: { open?: boolean } = {}): Promise<Check[]> {
  const area = `host ${host.name}`;
  const probe = await safeProbe(host, env);
  if (probe.reach === "auth") {
    const check: Check = {
      area,
      level: "warn",
      text: `${authNotice(host.name)}: the network's SSH rule is in check mode, which asks again every few hours; the link is not shown`,
      ...(o.open ? { manual: await openAuthLink(host, env) } : { hint: `turno host doctor ${host.name} --open` }),
    };
    EXIT_OF.set(check, Exit.hostAuth);
    return [check];
  }
  if (probe.reach === "key" || probe.reach === "down") {
    const check: Check =
      probe.reach === "key"
        ? await keyCheck(host, env, area)
        : {
            area,
            level: "fail",
            text: `${host.name} did not answer${probe.detail ? ` (${probe.detail})` : ""}`,
            manual: `run ssh ${host.ssh} by hand to see why`,
          };
    EXIT_OF.set(check, Exit.hostUnreachable);
    return [check];
  }

  const out: Check[] = [{ area, level: "ok", text: `${host.name} answers over SSH without prompting` }];
  const home = homeCheck(host, probe, env, area);
  if (probe.reach === "no-turno") {
    out.push({
      area,
      level: "fail",
      text: `turno is not installed on ${host.name}`,
      manual: `install it there: npm install --global turno-cli (on ${host.name})`,
    });
    return home ? [...out, home] : out;
  }

  const local = packageInfo().version;
  if (!probe.turnoVersion)
    out.push({
      area,
      level: "warn",
      text: `turno on ${host.name} did not say its version`,
      manual: `run turno version on ${host.name}`,
    });
  else if (probe.turnoVersion === local)
    out.push({ area, level: "ok", text: `turno ${local} on ${host.name}, the same as here` });
  else
    out.push({
      area,
      level: "warn",
      text: `turno ${probe.turnoVersion} on ${host.name}, ${local} here`,
      manual: "install the same version on both: npm install --global turno-cli@latest on the one behind",
    });
  const [browser, orca, details] = await Promise.all([
    localVersion("turno-browser", env),
    host.orca !== undefined ? orcaChecks({ ...host, orca: host.orca }, probe, env, area) : Promise.resolve([]),
    detailChecks(host, env, area),
  ]);
  const browserRow = browserCheck(host, probe, browser, area);
  if (browserRow) out.push(browserRow);
  out.push(...orca, ...details);
  if (home) out.push(home);
  return out;
}
