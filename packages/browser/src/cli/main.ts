#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CliError,
  type ColorMode,
  Exit,
  type Io,
  UsageError,
  columns,
  confirm,
  defaultIo,
  exitName,
  fail,
  isColorMode,
  jsonError,
  noInputReason,
  style,
  withoutAsk,
  wrap,
} from "turno-core/cli";
import { enableCompileCache } from "../compile-cache.js";
import { isValidIdentityId } from "../ids.js";
import { PACKAGE_VERSION } from "../runtime-stats.js";
import type { BrowserCli } from "./commands.js";
import type { CliDeps } from "./context.js";

/**
 * `turno-browser <command>`: the identity commands on their own, without turno-cli. The same
 * commands run inside turno as `turno browser <command>`; only the names in help and hints
 * differ. The MCP server itself is the other program of this package, `turno-browser-mcp`.
 *
 * This file loads only what every run needs. `--version` loads nothing more, `do` (and its short
 * form `<id> <action>`) loads its own modules (`do-entry.ts`), and the other commands load the
 * whole table (`commands.ts`, and the `api` it is called with) when one of them runs, so a call
 * from an agent does not wait for the host, the doctor, the vault and the engines to load.
 */

const PROGRAM = "turno-browser";

/** The sections of `turno-browser --help`, in order. */
const SECTIONS: readonly { title: string; commands: readonly string[] }[] = [
  { title: "Start here", commands: ["init"] },
  { title: "Identities", commands: ["list", "add", "show", "set", "login", "remove"] },
  { title: "Connect an agent", commands: ["setup"] },
  { title: "Sign-ins and sessions", commands: ["vault", "secret", "export", "import", "scrub", "clear-site"] },
  { title: "Flows and recordings", commands: ["record", "teach", "flows", "replay", "traces"] },
  { title: "Watch and take over", commands: ["live", "pause", "resume", "relay"] },
  { title: "From the shell", commands: ["do", "tabs", "sessions", "background"] },
  { title: "Checks", commands: ["status", "host", "doctor", "reputation", "bandwidth", "bench"] },
];

export function version(): string {
  return PACKAGE_VERSION;
}

/** The main help: every command by section, drawn the way turno draws its own. */
export function renderHelp(io: Io, cli: BrowserCli, compact = false): string[] {
  const s = style(io);
  const width = Math.min(s.width, 100);
  const out: string[] = [];
  if (!compact) {
    const tagline = `${PROGRAM}: a browser your agents use with your accounts. It stays light on your machine, and the model never sees your passwords.`;
    const first = wrap(tagline, width);
    out.push(s.color ? `${s.bold(s.accent(PROGRAM))}${s.bold(first[0]!.slice(PROGRAM.length))}` : first[0]!);
    for (const l of first.slice(1)) out.push(s.bold(l));
  }
  if (cli.subs.init)
    out.push(
      "",
      `New here? ${s.accent(`${PROGRAM} init`)} sets it up step by step: an identity, a sign-in, your agent.`,
    );
  out.push("", s.header("Usage"));
  out.push(
    columns([
      [`${PROGRAM} <command> [flags]`, "manage identities: persistent Chrome profiles your agents sign in with"],
      [`${PROGRAM} <command> --help`, "the flags and examples of one command"],
      ["turno-browser-mcp --identity <id>", "the MCP server an agent runs for one identity (--help)"],
      [`${PROGRAM} completion <zsh|bash|fish>`, "shell completion for commands, identities and flags (--help)"],
    ]),
  );
  const left = Math.max(...SECTIONS.flatMap((x) => x.commands.map((n) => n.length)));
  for (const section of SECTIONS) {
    out.push("", s.header(section.title));
    const commands =
      section.title === "From the shell" && cli.subs.cdp ? [...section.commands, "cdp"] : section.commands;
    out.push(
      columns(
        commands.map((n) => [n, cli.subs[n]?.summary ?? ""] as const),
        2,
        32,
        left,
      ),
    );
  }
  out.push("", s.header("Flags of every command"));
  out.push(
    columns([
      ["--json", "machine output, on commands that read (--json=fields lists the fields)"],
      ["--dry-run", "say what a command that writes would do, and do nothing"],
      ["--no-input", "never ask a question (also TURNO_NO_INPUT=1)"],
      ["--orphan-guard on|off", "clean up Chrome if this process dies (also TURNO_BROWSER_ORPHAN_GUARD=on)"],
      [
        "--compact-output auto|on|off",
        "short plain text, auto for agents outside a terminal (TURNO_BROWSER_COMPACT, default off)",
      ],
      ["--color auto|always|never", "colors in the output (also NO_COLOR, TURNO_COLOR)"],
      ["--version", `the ${PROGRAM} version`],
    ]),
  );
  out.push("", s.muted(`${PROGRAM} help <command> prints the same as ${PROGRAM} <command> --help.`));
  return compact
    ? out
        .flatMap((block) => block.split("\n"))
        .filter(Boolean)
        .map((line) => line.trim().replace(/ +/g, " "))
    : out;
}

/**
 * The names of the commands in the table (`commands.ts`), hidden ones included. It lets a run tell
 * `turno-browser <id> <action>` from a command without loading the table; a test keeps it equal to
 * the table's own.
 */
export const SUBCOMMANDS: readonly string[] = [
  "init",
  "setup",
  "background",
  "tabs",
  "sessions",
  "secret",
  "identities",
  "list",
  "add",
  "show",
  "set",
  "status",
  "host",
  "doctor",
  "install-browser",
  "reputation",
  "scrub",
  "clear-site",
  "bandwidth",
  "vault",
  "record",
  "flows",
  "replay",
  "teach",
  "traces",
  "live",
  "pause",
  "resume",
  "relay",
  "export",
  "import",
  "remove",
  "rm",
  "destroy",
  "login",
  "do",
  "bench",
];

function colorValue(v: string | undefined): ColorMode {
  if (isColorMode(v)) return v;
  return fail(
    v === undefined || v.startsWith("-")
      ? "--color needs a value: auto, always or never"
      : `--color ${v}: use auto, always or never`,
  );
}

/**
 * Take the global flags out of argv: `--no-input` and `--color auto|always|never` (or
 * `--color=<mode>`), before the command or among its flags, never after `--`. Among the flags of
 * set and add, whose own --color is the identity's palette, only those three values count, so
 * `set work --color ocean` keeps its --color.
 */
export function takeGlobals(argv: readonly string[]): { argv: string[]; noInput: boolean; color?: ColorMode } {
  const end = argv.indexOf("--");
  const own = end < 0 ? argv : argv.slice(0, end);
  const kept: string[] = [];
  let noInput = false;
  let color: ColorMode | undefined;
  for (let i = 0; i < own.length; i++) {
    const a = own[i]!;
    const always = kept.length === 0 || (kept[0] !== "set" && kept[0] !== "add");
    const inline = a.startsWith("--color=") ? a.slice("--color=".length) : undefined;
    if (a === "--no-input") noInput = true;
    else if (a === "--color" && (always || isColorMode(own[i + 1]))) color = colorValue(own[++i]);
    else if (inline !== undefined && (always || isColorMode(inline))) color = colorValue(inline);
    else kept.push(a);
  }
  return { argv: [...kept, ...(end < 0 ? [] : argv.slice(end))], noInput, ...(color ? { color } : {}) };
}

/** Whether this run asked for --json: then an error is a JSON line on stderr. */
function wantsJson(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  return (end < 0 ? argv : argv.slice(0, end)).some((a) => a === "--json" || a.startsWith("--json="));
}

/** Error classes whose message is the whole story: printed without a stack trace. */
const ONE_LINE_ERRORS = new Set(["SecretError", "IdentityError", "VaultError", "SealError", "FlowError", "LiveError"]);

function report(err: unknown, io: Io, json: boolean): number {
  const e = err as Error;
  const code = err instanceof UsageError ? Exit.usage : err instanceof CliError ? err.code : Exit.failure;
  const known = err instanceof UsageError || err instanceof CliError || ONE_LINE_ERRORS.has(e?.name);
  if (json) {
    const fields = (err as { fields?: unknown }).fields;
    io.err(
      jsonError(e?.message ?? String(err), code, exitName(code), {
        ...(Array.isArray(fields) ? { fields } : {}),
        ...(known ? {} : { stack: e?.stack }),
      }),
    );
  } else io.err(`${PROGRAM}: ${known ? e.message : (e?.stack ?? e?.message ?? String(err))}`);
  return code;
}

/** How the commands ask a person, besides the `api` they are called with. */
function cliDeps(): Omit<CliDeps, "api"> {
  return {
    interactive: (o) => Boolean(o.ask),
    confirm: (question, o) => confirm(o, question.replace(/ \[y\/N\] $/, "")),
  };
}

/** Every command, with the `api` they call: loaded when a command other than `do` and `--version` runs. */
async function loadCli(env: NodeJS.ProcessEnv): Promise<BrowserCli> {
  const { api } = await import("../api.js");
  const { browserCli } = await import("./commands.js");
  const { standaloneHost } = await import("./context.js");
  return browserCli(standaloneHost(), { api, ...cliDeps() }, env);
}

export async function main(args: string[], io: Io = defaultIo()): Promise<number> {
  let picked: ReturnType<typeof takeGlobals>;
  let compact = false;
  try {
    const separator = args.indexOf("--");
    const ownArgs = separator < 0 ? args : args.slice(0, separator);
    const mode = io.env.TURNO_BROWSER_COMPACT;
    if (
      (mode !== undefined && mode !== "off") ||
      ownArgs.some((arg) => arg === "--compact-output" || arg.startsWith("--compact-output="))
    ) {
      const { compactIo, takeCompact } = await import("../compact-output.js");
      const output = takeCompact(args, io.env, io.isTty);
      picked = takeGlobals(output.argv);
      compact = output.compact;
      if (compact) io = compactIo(io);
    } else picked = takeGlobals(args);
  } catch (err) {
    io.err(`${PROGRAM}: ${(err as Error).message}`);
    return Exit.usage;
  }
  if (picked.color && !compact) io = { ...io, color: picked.color };
  // --no-input is TURNO_NO_INPUT=1, as in turno.
  if (picked.noInput) io = { ...withoutAsk(io), env: { ...io.env, TURNO_NO_INPUT: "1" } };
  else if (io.ask && noInputReason(io.env)) io = withoutAsk(io);
  const [head, ...tail] = picked.argv;
  const json = wantsJson(picked.argv);
  try {
    if (head === "--version" || head === "-v") {
      io.out(`${PROGRAM} ${version()}`);
      return Exit.ok;
    }
    if (head === "do") {
      const { runDo } = await import("./do-entry.js");
      return await runDo(tail, io, cliDeps());
    }
    if (head === "completion" || (head === "help" && tail[0] === "completion")) {
      const { COMPLETION_USAGE, completionScript } = await import("./completion.js");
      if (head === "help" || tail[0] === "--help" || tail[0] === "-h") {
        io.out(COMPLETION_USAGE(PROGRAM));
        return Exit.ok;
      }
      const script = completionScript(PROGRAM, tail[0]);
      if (!script || tail.length > 1) throw new UsageError(`usage: ${PROGRAM} completion <zsh|bash|fish>`);
      io.out(script.trimEnd());
      return Exit.ok;
    }
    const cdpCommand = head === "cdp" && (await import("../cdp-gate.js")).cdpEnabled(io.env);
    // `<id> <action>`, the short form of `do <id> <action>`: the table's own test (`help` is handled below).
    if (
      head !== undefined &&
      head !== "help" &&
      !cdpCommand &&
      tail[0] !== undefined &&
      !SUBCOMMANDS.includes(head) &&
      isValidIdentityId(head)
    ) {
      const entry = await import("./do-entry.js");
      if (entry.isDoAction(tail[0])) return await entry.runShortDo(picked.argv, io, cliDeps());
    }
    const cli = await loadCli(io.env);
    if (head === undefined || head === "-h" || head === "--help" || (head === "help" && !tail.length)) {
      for (const l of renderHelp(io, cli, compact)) io.out(l);
      return Exit.ok;
    }
    if (head === "__complete") {
      const { complete } = await import("./completion.js");
      const words = tail[0] === "--" ? tail.slice(1) : tail;
      for (const c of complete(words.length ? words : [""], cli.subs, io.env)) io.out(c);
      return Exit.ok;
    }
    if (head === "help") return await cli.command.run([...tail, "--help"], io);
    if (head.startsWith("-")) return fail(`unknown option ${head} (${PROGRAM} --help)`);
    return await cli.command.run(picked.argv, io);
  } catch (err) {
    return report(err, io, json);
  }
}

function isEntry(): boolean {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

export async function startCli(args: string[]): Promise<number> {
  const separator = args.indexOf("--");
  const ownArgs = separator < 0 ? args : args.slice(0, separator);
  if (
    ownArgs.some((arg) => arg === "--orphan-guard" || arg.startsWith("--orphan-guard=")) ||
    Object.entries(process.env).some(
      ([name, value]) => name.startsWith("TURNO_BROWSER_") && name !== "TURNO_BROWSER_COMPACT" && value === "on",
    )
  ) {
    const { enabledDriverPatches, installDriverHook, takeDriverArgs } = await import("../driver-patches/hook.js");
    const { limitServerCoreDumps, orphanGuardPatch } = await import("../driver-patches/orphan-guard.js");
    const taken = takeDriverArgs(ownArgs, process.env, [orphanGuardPatch]);
    if (taken.problems.length) {
      process.stderr.write(`${PROGRAM}: ${taken.problems.join("\n")}\n`);
      return Exit.usage;
    }
    args = separator < 0 ? taken.rest : [...taken.rest, ...args.slice(separator)];
    limitServerCoreDumps(process.env);
    const { driverPatchesAtStart } = await import("../driver-patches/report.js");
    installDriverHook(driverPatchesAtStart(enabledDriverPatches(process.env), PROGRAM));
  }
  return main(args);
}

if (isEntry()) {
  // Before the first command module loads, so it and everything it imports come from the cache.
  enableCompileCache();
  startCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${PROGRAM}: ${(err as Error).stack ?? err}\n`);
      process.exitCode = 1;
    },
  );
}
