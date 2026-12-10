/**
 * `turno <profile> --on <host>` (and `turno run|auto --on`): open a profile on another machine from
 * `[hosts]` in config.toml, in Orca or in tmux. One scrubbed call checks the host first, so no
 * terminal is ever opened on a host that would print an authorization link.
 */
import { basename, resolve } from "node:path";
import type { Host, HostProbe, Reach } from "../core/remote.js";
import { CliError, type Io, UsageError } from "./io.js";

export interface OnFlags {
  on: string;
  cwd?: string;
  name?: string;
  promptFile?: string;
  via?: "orca" | "tmux";
  noGateway: boolean;
  /** What goes to the remote turno after the profile: the other words, then `--` and what follows it. */
  rest: string[];
}

type ValueKey = "on" | "cwd" | "name" | "promptFile" | "via";
const VALUE_FLAGS = new Map<string, ValueKey>([
  ["--on", "on"],
  ["--cwd", "cwd"],
  ["--name", "name"],
  ["--prompt-file", "promptFile"],
  ["--via", "via"],
]);

/**
 * turno's own flags for a launch on another host, taken from the words before the first `--`:
 * `--on`, `--cwd`, `--name`, `--prompt-file`, `--via` (each as `--flag value` or `--flag=value`)
 * and `--no-gateway`. Undefined, with nothing taken, when there is no `--on` before `--`.
 */
export function takeOnFlags(args: readonly string[]): OnFlags | undefined {
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  if (!own.some((a) => a === "--on" || a.startsWith("--on="))) return undefined;
  const values: Partial<Record<ValueKey, string>> = {};
  const rest: string[] = [];
  let noGateway = false;
  for (let i = 0; i < own.length; i++) {
    const a = own[i]!;
    if (a === "--no-gateway") {
      noGateway = true;
      continue;
    }
    const eq = a.indexOf("=");
    const flag = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    const key = VALUE_FLAGS.get(flag);
    if (!key) {
      rest.push(a);
      continue;
    }
    const value = flag === a ? own[++i] : a.slice(eq + 1);
    if (!value) throw new UsageError(`${flag} needs a value`);
    values[key] = value;
  }
  const { via, on, ...other } = values;
  if (via !== undefined && via !== "orca" && via !== "tmux") throw new UsageError(`--via ${via}: use orca or tmux`);
  return {
    on: on!,
    ...other,
    ...(via ? { via } : {}),
    noGateway,
    rest: end < 0 ? rest : [...rest, ...args.slice(end)],
  };
}

/** `path` without trailing slashes; `/` stays `/`. */
function trimSlashes(path: string): string {
  return path.replace(/(.)\/+$/, "$1");
}

/** Whether `path` is `home` or a path under it (trailing slashes of `home` do not count). */
function isUnder(path: string, home: string): boolean {
  const h = trimSlashes(home);
  return path === h || path.startsWith(h === "/" ? "/" : `${h}/`);
}

/** `local` on the host: a path under the local home moves under the host's home; any other stays as it is. */
export function mapPath(local: string, localHome: string, remoteHome: string): string {
  if (!isUnder(local, localHome)) return local;
  const home = trimSlashes(localHome);
  const there = trimSlashes(remoteHome);
  const tail = local.slice(home === "/" ? 0 : home.length);
  return tail ? (there === "/" ? tail : there + tail) : there;
}

/**
 * Values of config.toml that go on a command line: refused, as a config.toml that does not load is,
 * when a program could read them as an option.
 */
function checkHostValues(host: Host, isAbsoluteLine: (path: string) => boolean): void {
  const refuse = (key: string, what: string): never => {
    throw new CliError(`hosts.${host.name}.${key} in config.toml ${what} (turno config edit)`);
  };
  const { home, orca } = host;
  if (home !== undefined && !isAbsoluteLine(home)) refuse("home", "must be an absolute path on one line");
  if (orca !== undefined && (orca.startsWith("-") || /[\r\n]/.test(orca)))
    refuse("orca", 'must be one line that does not start with "-"');
}

/** The tmux session for a profile and a name: `turno-<profile>-<name>`, lowercased, reduced to [a-z0-9_-]. */
function sessionName(profile: string, name: string): string {
  return `turno-${profile}-${name}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
}

/**
 * Open `target` (a profile, or `turno auto` on the host) on the host `f.on`. The host is probed
 * first (reach, turno, profiles), then the folder; only then is the prompt sent and a terminal
 * opened, in Orca or in tmux.
 */
export async function launchOn(target: { profile: string } | { auto: true }, f: OnFlags, io: Io): Promise<number> {
  if (process.platform === "win32") throw new UsageError("turno --on runs from macOS or Linux");
  const [{ readFileSync }, { homedir }, { isValidProfileName, loadConfig }, remote, { firstLine }, sh] =
    await Promise.all([
      import("node:fs"),
      import("node:os"),
      import("../core/config.js"),
      import("../core/remote.js"),
      import("../core/scrub.js"),
      import("../core/shquote.js"),
    ]);
  const { quoteSh, shLine } = sh;
  /**
   * The error for a host turno could not use (7 when it asks to authorize, 6 when it cannot be
   * reached), with the doctor command that goes on from there.
   */
  const reachError = (host: Host, reach: Reach, detail: string | undefined): CliError => {
    const { text, exit } = remote.unreached(host, reach, detail);
    const next =
      reach === "auth"
        ? `run: turno host doctor ${host.name} --open`
        : `turno host doctor ${host.name} ${reach === "key" ? "says what to do" : "says why"}`;
    return new CliError(`${text}; ${next}`, exit);
  };
  const env = io.env;
  const profile = "profile" in target ? target.profile : undefined;
  if (profile !== undefined && !isValidProfileName(profile))
    throw new UsageError(`unknown command '${profile}' (turno --help)`);

  let config;
  try {
    config = loadConfig(env);
  } catch (err) {
    throw new CliError((err as Error).message);
  }
  const host = remote.resolveHost(f.on, config);
  checkHostValues(host, remote.isAbsoluteLine);

  let prompt: string | undefined;
  if (f.promptFile !== undefined) {
    try {
      prompt = readFileSync(resolve(f.promptFile), "utf8");
    } catch (err) {
      throw new UsageError(`cannot read --prompt-file ${f.promptFile}: ${(err as Error).message}`);
    }
  }

  const probe: HostProbe = await remote.probeHost(host, env, { profiles: true });
  if (probe.reach === "no-turno")
    throw new CliError(
      `turno is not installed on ${host.name}; install it there (npm install --global turno-cli), then run: turno host doctor ${host.name}`,
    );
  if (probe.reach !== "yes") throw reachError(host, probe.reach, probe.detail);
  const turno = probe.turno!;
  // Profiles that could not be read are not "none": the host's turno then says whether the profile exists.
  if (profile !== undefined && probe.profiles !== undefined && !probe.profiles.includes(profile)) {
    const known = probe.profiles.length ? `its profiles: ${probe.profiles.join(", ")}` : "it lists no profiles";
    throw new UsageError(`no profile '${profile}' on ${host.name}; ${known}`);
  }

  const remoteHome = host.home ?? probe.home;
  const local = resolve(f.cwd ?? process.cwd());
  const localHome = env.HOME || homedir();
  if (isUnder(local, localHome) && !remoteHome)
    throw new CliError(`the home folder of ${host.name} is unknown; turno host doctor ${host.name} --fix records it`);
  const dir = remoteHome ? mapPath(local, localHome, remoteHome) : local;

  /** One bounded, scrubbed call; a host that stopped answering since the probe is the same error. */
  const call = async (script: string, stdin?: string) => {
    const r = await remote.runRemote(host, script, { env, ...(stdin !== undefined ? { stdin } : {}) });
    if (r.reach === "yes") return r;
    throw reachError(host, r.reach, r.reach === "auth" ? undefined : firstLine(r.stderr));
  };
  const shown = profile ?? "auto";
  const name = f.name ?? basename(dir);
  // It goes on Orca's command line as the title: a leading "-" would read as an option there.
  if (name.startsWith("-"))
    throw new UsageError(`the name "${name}" starts with "-"; pass another one with --name <name>`);
  const session = sessionName(shown, name);
  // RemoteCommand=none: an alias that sets its own remote command would run that instead of tmux.
  const attach = `ssh -t -o RemoteCommand=none ${quoteSh(host.ssh)} tmux attach -t ${session}`;
  // Whether that tmux session already runs: it is attached to, never replaced, and gets no prompt.
  const folder = await call(
    `turno_section dir; if [ -d ${quoteSh(dir)} ]; then echo yes; fi
turno_section session; if command -v tmux >/dev/null 2>&1 && tmux has-session -t ${quoteSh(`=${session}`)} 2>/dev/null; then echo yes; fi`,
  );
  if (folder.sections.dir?.trim() !== "yes") throw new UsageError(`${dir} does not exist on ${host.name}`);
  const running = folder.sections.session?.trim() === "yes";

  let via = f.via;
  const orcaEnv = host.orca ?? host.name;
  if (!via) {
    const { localVersion } = await import("./host-checks.js");
    via = host.orca !== undefined && (await localVersion(remote.orcaCommand(env), env)) ? "orca" : "tmux";
  }
  if (via === "tmux" && !probe.tmux) throw new CliError(`tmux is not installed on ${host.name}`);
  const terminal = io.isTty && Boolean(process.stdin.isTTY);
  if (via === "tmux" && running && prompt !== undefined)
    throw new CliError(
      `the tmux session ${session} already runs on ${host.name}, so it would not get the prompt; attach with: ${attach}, or choose another --name`,
    );
  if (via === "tmux" && running && !terminal) {
    io.out(`the tmux session ${session} already runs on ${host.name}; attach with:`);
    io.out(`  ${attach}`);
    return 0;
  }

  // Orca: the workspace that holds the folder is found before anything is written on the host.
  let worktree: string | undefined;
  if (via === "orca") worktree = await orcaWorkspace(host, orcaEnv, dir, env);

  // The prompt goes over ssh's stdin to a private file the wrapper reads and deletes.
  let promptPath: string | undefined;
  if (prompt !== undefined) {
    const sent = await call(
      `umask 077
mkdir -p "$HOME/.local/state/turno/prompts" || exit 1
turno_f=$(mktemp "$HOME/.local/state/turno/prompts/p.XXXXXX") || exit 1
if ! cat > "$turno_f"; then rm -f "$turno_f"; exit 1; fi
turno_section path; printf '%s\\n' "$turno_f"`,
      prompt,
    );
    promptPath = sent.sections.path?.trim();
    if (sent.code !== 0 || !promptPath || !remote.isAbsoluteLine(promptPath))
      throw new CliError(`could not send the prompt to ${host.name}`);
  }
  const forget = async (): Promise<void> => {
    if (promptPath) await remote.runRemote(host, `rm -f ${quoteSh(promptPath)}`, { env }).catch(() => undefined);
  };

  // The one sh line the terminal runs: no prelude there, so turno is named by the path the probe found.
  let rest = f.rest;
  const head = [turno, profile ?? "auto"];
  if (profile === undefined && (rest[0] === "--agent" || rest[0]?.startsWith("--agent="))) {
    // `turno auto` reads --agent only as its first word.
    const n = rest[0] === "--agent" ? 2 : 1;
    head.push(...rest.slice(0, n));
    rest = rest.slice(n);
  }
  // TURNO_SAFE=1 here means safe mode there too: the host's turno does not see this environment.
  const { wantsSafe } = await import("./launch.js");
  if (f.noGateway || wantsSafe([], env)) head.push("--no-gateway");
  // The prompt goes right after a "--", so text that starts with "-" (front matter, a list) is never
  // read as an option; the agent's own flags stay before it.
  const end = rest.indexOf("--");
  const [own, after] = end < 0 ? [rest, []] : [rest.slice(0, end), rest.slice(end + 1)];
  const words = (list: string[]) => (list.length ? ` ${shLine(list)}` : "");
  const start = promptPath
    ? `exec ${shLine(head)}${words(own)} '--' "$p"${words(after)}`
    : `exec ${shLine(head)}${words(rest)}`;
  const cd = `cd ${quoteSh(dir)} && ${start}`;
  const wrapper = promptPath ? `p=$(cat ${quoteSh(promptPath)}) && rm -f ${quoteSh(promptPath)} && ${cd}` : cd;
  // Orca types it into the host's login shell and tmux hands it to the default shell: either may be fish.
  const command = remote.remoteCommand(wrapper);

  if (via === "orca") {
    const { runLocal } = await import("./host-checks.js");
    const cmd = remote.orcaCommand(env);
    const run = await runLocal(
      cmd,
      [
        "terminal",
        "create",
        "--environment",
        orcaEnv,
        "--worktree",
        worktree!,
        "--title",
        name,
        "--command",
        command,
        "--json",
      ],
      env,
    );
    if (run.error || run.code !== 0) {
      await forget();
      const why = run.error ? run.error.message : (firstLine(run.stderr) ?? firstLine(run.stdout));
      throw new CliError(`${cmd} terminal create failed${why ? `: ${why}` : ""}; or open it with --via tmux`);
    }
    io.out(`opened ${shown} on ${host.name} in Orca (${name})`);
    return 0;
  }

  const where = `-s ${quoteSh(session)} -c ${quoteSh(dir)} ${quoteSh(command)}`;

  if (terminal) {
    // -A attaches to the session when it already runs. Every runRemote call is over, so no
    // handler of theirs stops turno while the session runs.
    const { runInherited } = await import("./launch.js");
    const code = await runInherited(
      "ssh",
      [
        ...remote.sshArgs(host.ssh, { tty: true, stdin: true }),
        remote.remoteCommand(`exec tmux new-session -A ${where}`),
      ],
      env,
    );
    // The wrapper removes the prompt file once it runs; after a failure it may still be there.
    if (code !== 0) await forget();
    return code;
  }

  // Without a terminal the session starts detached (-A would attach, which needs one): tmux puts its
  // server in a session of its own, outside the call's process group, so the call's watchdog does
  // not stop the agent.
  let started: Awaited<ReturnType<typeof call>>;
  try {
    started = await call(`turno_section out; tmux new-session -d ${where} 2>&1`);
  } catch (err) {
    await forget();
    throw err;
  }
  if (started.code !== 0) {
    await forget();
    const why = firstLine(started.sections.out ?? "");
    throw new CliError(`tmux on ${host.name} did not start the session${why ? `: ${why}` : ""}`);
  }
  io.out(`started ${shown} on ${host.name} in tmux session ${session}; attach with:`);
  io.out(`  ${attach}`);
  return 0;
}

interface WorkspaceRow {
  path: string;
  /** The row's own `--worktree` selector; undefined when Orca gives the row no route (`address: null`). */
  worktree?: string;
}

/**
 * The rows of `orca worktree ps --json`: `result.worktrees[]`, each with a `path` and an `address`
 * whose `worktree` is the selector (or null). Undefined when the answer has another shape.
 */
function workspaceRows(stdout: string): { rows: WorkspaceRow[]; truncated: boolean } | undefined {
  let result: unknown;
  try {
    result = (JSON.parse(stdout) as { result?: unknown } | null)?.result;
  } catch {
    return undefined;
  }
  const list = (result as { worktrees?: unknown } | null | undefined)?.worktrees;
  if (!Array.isArray(list)) return undefined;
  const rows: WorkspaceRow[] = [];
  for (const row of list) {
    const { path, address } = (row ?? {}) as { path?: unknown; address?: unknown };
    if (typeof path !== "string") return undefined;
    if (address === null || address === undefined) {
      rows.push({ path });
      continue;
    }
    const worktree = (address as { worktree?: unknown }).worktree;
    if (typeof worktree !== "string") return undefined;
    rows.push({ path, worktree });
  }
  return { rows, truncated: (result as { truncated?: unknown }).truncated === true };
}

/**
 * The `--worktree` selector of the innermost Orca workspace on `orcaEnv` that holds `dir`, from
 * each row's own address (a row without one has no route and is skipped). Fails with the command
 * that adds a folder workspace, or `--via tmux`.
 */
async function orcaWorkspace(host: Host, orcaEnv: string, dir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const [{ runLocal }, { orcaCommand }, { firstLine }, { quoteSh }] = await Promise.all([
    import("./host-checks.js"),
    import("../core/remote.js"),
    import("../core/scrub.js"),
    import("../core/shquote.js"),
  ]);
  const cmd = orcaCommand(env);
  const run = await runLocal(cmd, ["worktree", "ps", "--environment", orcaEnv, "--json"], env);
  if (run.error?.code === "ENOENT")
    throw new CliError(`Orca was not found (${cmd}); install Orca, set ORCA_CLI_COMMAND, or open it with --via tmux`);
  if (run.error || run.code !== 0) {
    const why = run.error ? run.error.message : firstLine(run.stderr);
    throw new CliError(
      `${cmd} worktree ps ${run.code === null && !run.error ? "did not answer in time" : "failed"}${why ? `: ${why}` : ""}; or open it with --via tmux`,
    );
  }
  const list = workspaceRows(run.stdout);
  if (!list)
    throw new CliError(
      `could not read the workspaces from ${cmd} worktree ps --environment ${orcaEnv} --json (no result.worktrees with path and address); or open it with --via tmux`,
    );
  let best: { path: string; worktree: string } | undefined;
  for (const row of list.rows) {
    // A row without an address has no route from here, and none is made up for it.
    const path = trimSlashes(row.path);
    if (!row.worktree || !path.startsWith("/") || !isUnder(dir, path)) continue;
    if (!best || path.length > best.path.length) best = { path, worktree: row.worktree };
  }
  if (best) return best.worktree;
  const more = list.truncated ? ` (${cmd} listed only part of them)` : "";
  throw new CliError(
    `no Orca workspace on ${host.name} holds ${dir}${more}; add one with: ${quoteSh(cmd)} repo add --environment ${quoteSh(orcaEnv)} --kind folder --path ${quoteSh(dir)}, or open it with --via tmux`,
  );
}
