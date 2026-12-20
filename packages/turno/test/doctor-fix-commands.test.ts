import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type BrowserCli, api } from "turno-browser";
import { expect, it } from "vitest";
import type { Command, Io } from "turno-core/cli";
import { browserCli } from "../src/cli/commands/browser.js";
import { COMMANDS } from "../src/cli/registry.js";
import { fakeIo } from "./helpers/cli.js";

/**
 * The commands turno prints run in turno's table: the fix lines extracted by doctorFindings from
 * every source in its DOCTOR_SOURCES (`turno browser doctor`'s included), the two sides of the
 * browser doctor's ternary fix, the `${names().browser} <command>` templates turno-browser's scan
 * reads in its source, which turno prints as `turno browser <command>`, and the lines `do`'s
 * errorHint prints with turno's names. turno-browser's side is
 * packages/browser/test/cli/command-names.test.ts. Commands other than `turno browser` are
 * looked up in turno's table (the command, and its subcommand), not run.
 *
 * Two files are loaded by their path, so this test needs the whole workspace installed, as CI's
 * install gives it: doctorFindings (apps/docs/scripts/lib/doctor-findings.mjs, the reader that
 * writes the troubleshooting pages, which needs the docs app's `typescript`), and turno-browser's
 * scan (packages/browser/test/helpers/command-names.ts), whose limits its comment states.
 * doctorFindings does not read a fix written as a ternary or held in a variable; the one ternary
 * in the browser doctor is listed by hand.
 */

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const io = () => fakeIo({ ...process.env });

interface Finding {
  file: string;
  line: number;
  fix?: string;
  hint?: string;
}

interface Named {
  where: string;
  file: string;
  words: string[];
}

interface Scan {
  namedCommands(root: string): Named[];
  notRun(cli: BrowserCli, host: "turno", named: readonly Named[], io: Io): Promise<string[]>;
  runs(cli: BrowserCli, words: readonly string[], io: Io): Promise<boolean>;
  hintLines(browser: string): string[];
}

const scan = async () =>
  (await import(pathToFileURL(join(ROOT, "packages/browser/test/helpers/command-names.ts")).href)) as Scan;

/** The fix lines doctorFindings extracts, from every doctor source. */
async function fixLines(): Promise<{ where: string; line: string }[]> {
  const url = pathToFileURL(join(ROOT, "apps/docs/scripts/lib/doctor-findings.mjs")).href;
  const { doctorFindings } = (await import(url)) as { doctorFindings(root: string): Finding[] };
  return doctorFindings(ROOT).flatMap((f) =>
    [f.fix, f.hint].filter((l) => l !== undefined).map((line) => ({ where: `${f.file}:${f.line}`, line })),
  );
}

it("names only commands turno has in the doctors' fix lines extracted by doctorFindings", async () => {
  const { runs } = await scan();
  const browser = browserCli(api);
  const commands = new Map<string, Command | undefined>();
  const load = async (name: string): Promise<Command | undefined> => {
    if (!commands.has(name))
      commands.set(name, Object.hasOwn(COMMANDS, name) ? (await COMMANDS[name]!()).command : undefined);
    return commands.get(name);
  };
  const lines = await fixLines();
  expect(lines.some((l) => l.where.startsWith("packages/browser/"))).toBe(true);
  const missing: string[] = [];
  for (const { where, line } of lines)
    for (const [, name, sub, verb] of line.matchAll(
      /(?<![\w-])turno ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?(?: ([a-z][a-z-]*))?/g,
    )) {
      if (name === "browser") {
        // `turno browser <command> [<verb>]`: run in turno-browser's commands with turno's host.
        if (!sub || !(await runs(browser, [sub, ...(verb ? [verb] : [])], io())))
          missing.push(`${where}: turno browser ${sub ?? ""} (${line})`);
        continue;
      }
      const command = await load(name!);
      if (!command) missing.push(`${where}: turno ${name} (${line})`);
      else if (sub && command.subcommands && !Object.hasOwn(command.subcommands, sub))
        missing.push(`${where}: turno ${name} ${sub} (${line})`);
    }
  expect(missing).toEqual([]);
});

it("names commands turno has on both sides of the browser doctor's ternary fix", async () => {
  const { runs } = await scan();
  const source = readFileSync(join(ROOT, "packages/browser/src/doctor.ts"), "utf8");
  expect(source).toMatch(/fix: other \? `turno browser set \$\{id\} --browser /);
  expect(source).toMatch(/--browser \$\{other\.id\}\$\{force\}` : "turno browser install-browser"/);
  expect(await runs(browserCli(api), ["set"], io())).toBe(true);
  expect(await runs(browserCli(api), ["install-browser"], io())).toBe(true);
  // What the bug was: turno has no `turno browser setup`.
  expect(await runs(browserCli(api), ["setup"], io())).toBe(false);
});

it("names only commands turno has wherever the scan reads one in turno-browser's messages", async () => {
  const { namedCommands, notRun } = await scan();
  const named = namedCommands(ROOT);
  expect(named.length).toBeGreaterThan(100);
  expect(await notRun(browserCli(api), "turno", named, io())).toEqual([]);
});

it("names only commands turno has in the lines do's errorHint prints with turno's names", async () => {
  const { hintLines, runs } = await scan();
  const lines = hintLines("turno browser");
  expect(lines).toHaveLength(2);
  const missing: string[] = [];
  for (const line of lines)
    for (const [, sub] of line.matchAll(/(?<![\w-])turno browser ([a-z][\w-]*)/g))
      if (!(await runs(browserCli(api), [sub!], io()))) missing.push(line);
  expect(missing).toEqual([]);
});
