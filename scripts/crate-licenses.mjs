#!/usr/bin/env node
// The crates linked into the turno-input binaries (native/turno-input) for the four platforms they
// are released for, with their licenses. scripts/licenses.mjs lists them in THIRD_PARTY_NOTICES.md.
// Build-only crates (proc macros) are left out: none of their code is in a binary.
//   node scripts/crate-licenses.mjs          fail if native/turno-input/licenses.json is out of date
//   node scripts/crate-licenses.mjs --write  regenerate it
// Needs cargo, so it runs in the turno-input CI job rather than in pnpm check.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const crate = fileURLToPath(new URL("../native/turno-input", import.meta.url));
export const FILE = join(crate, "licenses.json");
const TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
];

/** Rows of `cargo tree --format '{p}|{l}|{r}'`, without the helper itself and without repeats. */
function parseTree(text, self = "turno-input") {
  const rows = new Map();
  for (const line of text.split("\n").filter(Boolean)) {
    // cargo marks a crate it already printed with a trailing " (*)".
    const [p, license, repository] = line.replace(/ \(\*\)$/, "").split("|");
    const [name, v] = p.split(" ");
    if (name !== self) rows.set(`${name} ${v}`, { name, version: v.replace(/^v/, ""), license, repository });
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tree = TARGETS.map((t) =>
    execFileSync(
      "cargo",
      ["tree", "--locked", "-e", "normal,no-proc-macro", "--target", t, "--prefix", "none", "--format", "{p}|{l}|{r}"],
      { cwd: crate, encoding: "utf8" },
    ),
  ).join("\n");
  const text = `${JSON.stringify(parseTree(tree), null, 2)}\n`;
  if (process.argv.includes("--write")) {
    writeFileSync(FILE, text);
    console.log(`wrote ${JSON.parse(text).length} crates to native/turno-input/licenses.json`);
  } else if (readFileSync(FILE, "utf8") !== text) {
    console.error("native/turno-input/licenses.json is out of date: run node scripts/crate-licenses.mjs --write");
    process.exit(1);
  } else console.log("ok  native/turno-input/licenses.json matches cargo tree");
}
