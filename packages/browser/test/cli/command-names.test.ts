import { readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { api } from "../../src/api.js";
import { browserCli } from "../../src/cli/commands.js";
import { standaloneHost } from "../../src/cli/context.js";
import { withNames } from "../../src/doctor.js";
import { STANDALONE_NAMES } from "../../src/names.js";
import {
  hintLines,
  hostOnly,
  namedCommands,
  namesIn,
  notRun,
  runs,
  sourceFile,
  staleHostOnly,
} from "../helpers/command-names.js";
import { deps, fakeIo } from "./helpers.js";

/**
 * The commands turno-browser's messages name run in turno-browser's own table: the doctor's fix
 * lines extracted by doctorFindings, the two sides of the one fix it writes as a ternary, the
 * `${names().browser} <command>` templates the scan in test/helpers/command-names.ts reads (with
 * its limits), and the lines `do`'s errorHint prints.
 * turno's side is packages/turno/test/doctor-fix-commands.test.ts.
 *
 * doctorFindings is apps/docs/scripts/lib/doctor-findings.mjs, the reader that writes the
 * troubleshooting pages, imported by its path: it needs the docs app installed (its
 * `typescript`), as the workspace install CI runs gives it. It does not read a fix written as a
 * ternary or held in a variable; the ternary at doctor.ts `fix: other ? ...` is listed by hand.
 */

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const SOURCE = "packages/browser/src/doctor.ts";
const cli = () => browserCli(standaloneHost(), deps(api));
const io = () => fakeIo({ ...process.env });

interface Finding {
  file: string;
  line: number;
  fix?: string;
  hint?: string;
}

/** The fix lines doctorFindings extracts from the browser doctor. */
async function fixLines(): Promise<{ where: string; line: string }[]> {
  const url = pathToFileURL(join(ROOT, "apps/docs/scripts/lib/doctor-findings.mjs")).href;
  const { doctorFindings } = (await import(url)) as { doctorFindings(root: string): Finding[] };
  return doctorFindings(ROOT)
    .filter((f) => f.file === SOURCE)
    .flatMap((f) =>
      [f.fix, f.hint].filter((l) => l !== undefined).map((line) => ({ where: `${f.file}:${f.line}`, line })),
    );
}

it("names only commands turno-browser has in the doctor's fix lines extracted by doctorFindings", async () => {
  const table = cli();
  const lines = await fixLines();
  expect(lines.length).toBeGreaterThan(10);
  const missing: string[] = [];
  for (const { where, line } of lines) {
    const printed = withNames(line, STANDALONE_NAMES);
    for (const [, sub, verb] of printed.matchAll(/(?<![\w-])turno-browser ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g))
      if (!(await runs(table, [sub!, ...(verb ? [verb] : [])], io()))) missing.push(`${where}: ${printed}`);
    // withNames turns every `turno browser` and `turno identity` command into turno-browser's.
    if (/(?<![\w-])turno (browser|identity) /.test(printed)) missing.push(`${where}: ${printed}`);
  }
  expect(missing).toEqual([]);
});

it("names commands turno-browser has on both sides of the doctor's ternary fix", async () => {
  const source = readFileSync(join(ROOT, SOURCE), "utf8");
  expect(source).toMatch(/fix: other \? `turno browser set \$\{id\} --browser /);
  expect(source).toMatch(/--browser \$\{other\.id\}\$\{force\}` : "turno browser install-browser"/);
  expect(await runs(cli(), ["set"], io())).toBe(true);
  expect(await runs(cli(), ["install-browser"], io())).toBe(true);
});

it("checks a verb after a command that is a group of its own", async () => {
  expect(await runs(cli(), ["secret", "remove"], io())).toBe(true);
  expect(await runs(cli(), ["secret", "delete"], io())).toBe(false);
  expect(await runs(cli(), ["vault", "add"], io())).toBe(true);
  expect(await runs(cli(), ["serve"], io())).toBe(false);
});

it("names only commands turno-browser has wherever the scan reads one with the host's names", async () => {
  const named = namedCommands(ROOT);
  expect(named.length).toBeGreaterThan(100);
  expect(staleHostOnly(named)).toEqual([]);
  expect(await notRun(cli(), "turno-browser", named, io())).toEqual([]);
});

it("names only commands turno-browser has in the lines do's errorHint prints", async () => {
  const lines = hintLines("turno-browser");
  expect(lines).toHaveLength(2);
  const missing: string[] = [];
  for (const line of lines)
    for (const [, sub] of line.matchAll(/(?<![\w-])turno-browser ([a-z][\w-]*)/g))
      if (!(await runs(cli(), [sub!], io()))) missing.push(line);
  expect(missing).toEqual([]);
});

it("reads a source's path with / on Windows too, so HOST_ONLY still matches it", () => {
  const src = "C:\\turno\\packages\\browser\\src";
  const file = sourceFile(src, `${src}\\cli\\init.ts`, win32);
  expect(file).toBe("cli/init.ts");
  expect(hostOnly({ where: `${file}:1`, file, words: ["init"] })?.host).toBe("turno-browser");
  const [named] = namesIn(
    "io.out(`${c.names.browser} serve school`);",
    sourceFile(src, `${src}\\cli\\commands.ts`, win32),
  );
  expect(hostOnly(named!)?.host).toBe("turno");
});

it("reads the host's name directly, through an alias or a parameter, with whole words", () => {
  const read = (text: string) => namesIn(text, "x.ts").map((n) => `${n.where} ${n.words.join(" ")}`);
  expect(read("`${names().browser} set ${id}` `${c.names.browser} vault add` `${n.browser} show`")).toEqual([
    "x.ts:1 set",
    "x.ts:1 vault add",
    "x.ts:1 show",
  ]);
  // An alias of `n.browser`, as setDetails in cli/identity.ts writes it, read in a later line.
  expect(read("const b = n.browser;\nreturn `(${b} show <id> lists)`;")).toEqual(["x.ts:2 show"]);
  // errorHint's parameter.
  expect(read("function errorHint(error: string, browser: string) {\n  `${browser} do ${id}`\n}")).toEqual([
    "x.ts:2 do",
  ]);
  // Two spaces before a verb, and a word that only starts like a command, are read whole.
  expect(read("`${c.names.browser}  secret  delete` `${c.names.browser} set2`")).toEqual([
    "x.ts:1 secret delete",
    "x.ts:1 set2",
  ]);
});
