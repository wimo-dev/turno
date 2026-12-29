import { readFileSync, readdirSync } from "node:fs";
import { join, type posix, relative, sep } from "node:path";
import type { Io } from "turno-core/cli";
import type { BrowserCli } from "../../src/cli/commands.js";
import { errorHint } from "../../src/cli/do.js";

/**
 * The commands turno-browser's messages name with the host's names (`${names().browser} set`,
 * `${c.names.browser} vault add`), read from the source, and a check that each one runs in a
 * command table: turno-browser's (packages/browser/test/cli/command-names.test.ts) and turno's
 * (packages/turno/test/doctor-fix-commands.test.ts, which loads this file by its path).
 *
 * A static scan, so it has limits. It reads a template's `${<names>.browser} <word> [<word>]`,
 * also through a local alias (`const b = n.browser;`) or a parameter named `browser` typed
 * `string` (errorHint's), and nothing else. Words are whole tokens after one or more spaces. An
 * alias or parameter counts in its whole file, not only in the function that declares it: a
 * template elsewhere in the file that uses the same local name for something else is read too,
 * and fails the check if it does not name a command; that over-match is the smaller change than
 * scoping by function. A command built by concatenation, or held in a variable before it is
 * written, is not seen. It does not know which side of a ternary or an `if` a line is on: a line
 * only one host prints goes in HOST_ONLY, with why. It is not doctorFindings (the reader of the
 * troubleshooting pages): this one reads every source file, and reads both sides of a ternary.
 */

/** One command a message names: where, and its words (the subcommand, and a verb after it). */
export interface Named {
  where: string;
  file: string;
  words: string[];
}

/**
 * Lines only one host prints, by file (and command, unless the whole file is that host's). An
 * entry with a command also says how many lines it covers, so a new line of the same command in
 * that file fails until someone reads it.
 */
export const HOST_ONLY: readonly {
  file: string;
  command?: string;
  count?: number;
  host: "turno-browser" | "turno";
  why: string;
}[] = [
  { file: "cli/init.ts", host: "turno-browser", why: "init is turno-browser's own" },
  { file: "cli/setup.ts", host: "turno-browser", why: "setup is turno-browser's own" },
  { file: "cli/secret.ts", host: "turno-browser", why: "secret is turno-browser's own" },
  { file: "cli/relay.ts", host: "turno-browser", why: "relay is turno-browser's own" },
  { file: "cli/background.ts", host: "turno-browser", why: "background is turno-browser's own" },
  {
    file: "cli/status.ts",
    command: "setup",
    count: 1,
    host: "turno-browser",
    why: "printed only when names.subject is empty",
  },
  {
    file: "cli/do.ts",
    command: "background",
    count: 1,
    host: "turno-browser",
    why: "printed only when names.subject is empty",
  },
  {
    file: "cli/commands.ts",
    command: "serve",
    count: 2,
    host: "turno",
    why: "printed only when the host has serve",
  },
];

/** What names the host's command: `${names().browser}`, `${c.names.browser}`, `${n.browser}`. */
const NAMES = String.raw`(?:names\(\)|[a-z]+\.names|n)\.browser`;
/** A local alias of it, as `const b = c.names.browser;`, and a parameter that takes it, `browser: string`. */
const ALIAS = new RegExp(String.raw`const (\w+) = ${NAMES};`, "g");
const PARAM = /[(,] *(browser): string\b/g;
/** A command's words after the name: whole tokens, so `set2` is read as `set2`, not `set`. */
const WORDS = String.raw` +([a-z][\w-]*)(?: +([a-z][\w-]*))?`;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? sources(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : [],
  );
}

/** A source's path under `src`, with `/` on every system: HOST_ONLY writes `cli/init.ts`. */
export function sourceFile(
  src: string,
  path: string,
  paths: Pick<typeof posix, "relative" | "sep"> = { relative, sep },
): string {
  return paths.relative(src, path).split(paths.sep).join("/");
}

/** The commands one source names with the host's names. */
export function namesIn(text: string, file: string): Named[] {
  const holders = [NAMES, ...new Set([...text.matchAll(ALIAS), ...text.matchAll(PARAM)].map((m) => m[1]!))];
  const out: Named[] = [];
  for (const holder of holders)
    for (const m of text.matchAll(new RegExp(String.raw`\$\{${holder}\}${WORDS}`, "g"))) {
      const line = text.slice(0, m.index).split("\n").length;
      out.push({ where: `${file}:${line}`, file, words: [m[1]!, ...(m[2] ? [m[2]] : [])] });
    }
  return out;
}

/** Every command the source of packages/browser/src names with the host's names. */
export function namedCommands(root: string): Named[] {
  const src = join(root, "packages/browser/src");
  return sources(src).flatMap((path) => namesIn(readFileSync(path, "utf8"), sourceFile(src, path)));
}

/** The HOST_ONLY entry a command falls under, if any. */
export function hostOnly(n: Named): (typeof HOST_ONLY)[number] | undefined {
  return HOST_ONLY.find((h) => h.file === n.file && (h.command === undefined || h.command === n.words[0]));
}

/** The lines `do`'s errorHint prints for the two errors it knows, with `browser` as the host's name. */
export function hintLines(browser: string): string[] {
  return [
    errorHint("Ref e99 not found in the current page snapshot.", browser, "work"),
    errorHint('"Learn more" does not match any elements.', browser, "work"),
  ].filter((l) => l !== undefined);
}

/**
 * The words that do not run in `cli`'s table, as `<words> --help` through its command: the
 * subcommand, and the verb after it when the subcommand is a group of its own (secret, vault,
 * host, background). Lines HOST_ONLY gives to the other host are skipped.
 */
export async function notRun(
  cli: BrowserCli,
  host: "turno-browser" | "turno",
  named: readonly Named[],
  io: Io,
): Promise<string[]> {
  const missing: string[] = [];
  for (const n of named) {
    if (hostOnly(n)?.host === (host === "turno" ? "turno-browser" : "turno")) continue;
    if (!(await runs(cli, n.words, io))) missing.push(`${n.where}: ${n.words.join(" ")}`);
  }
  return missing;
}

/**
 * True when `words` run in `cli`'s table: `<words> --help` exits 0. An unknown verb of a nested
 * group is a usage error the group throws; any other error is the test's to see.
 */
export async function runs(cli: BrowserCli, words: readonly string[], io: Io): Promise<boolean> {
  const [sub, verb] = words;
  if (!sub || !Object.hasOwn(cli.subs, sub)) return false;
  const nested = cli.subs[sub]!.ownHelp && verb !== undefined;
  try {
    return (await cli.command.run([sub, ...(nested ? [verb] : []), "--help"], io)) === 0;
  } catch (err) {
    if ((err as Error).name === "UsageError") return false;
    throw err;
  }
}

/** HOST_ONLY entries no line matches any more, or that cover another number of lines: stale, so they fail. */
export function staleHostOnly(named: readonly Named[]): string[] {
  return HOST_ONLY.flatMap((h) => {
    const covered = named.filter((n) => hostOnly(n) === h).length;
    const name = `${h.file}${h.command ? ` ${h.command}` : ""}`;
    if (covered === 0) return [`${name}: no line`];
    return h.count !== undefined && covered !== h.count ? [`${name}: ${covered} lines, not ${h.count}`] : [];
  });
}
