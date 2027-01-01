// Fails when a tracked text file still holds the lines git writes around a merge conflict.
// A start (`<<<<<<< label`) or end (`>>>>>>> label`) line is reported wherever it appears.
// The separator (`=======`) and the diff3 base line (`||||||| label`) are reported only after a
// start line and before its end line: alone, `=======` is a markdown setext underline and
// `|||||||` an empty table row, and neither is a conflict.
// Every marker is seven characters then a space, a tab or the line end, as in `git diff --check`:
// so a separator with trailing blanks, inside a block, is reported too. A UTF-8 BOM is dropped
// before the first line is read, so a start marker right after it is still seen.
// Binary files are skipped: a NUL byte in the first 8000 bytes (the test git uses), or the
// `binary` or `-text` attribute, from the repository's own attributes only. Git would also read a
// global attributes file ($XDG_CONFIG_HOME/git/attributes by default, even with no global config,
// or core.attributesFile) and the system one, and either could mark a file -text and hide its
// markers on one machine: git runs here with neither, and with no global or system config.
// Two cases are reported on purpose, as `git diff --check` reports them: a bare line of exactly
// seven `<` or `>` (a start or end with no label), and a conflict written as an example inside a
// fenced block of the docs. Write such an example with a marker of another length.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { devNull } from "node:os";

const START = /^<{7}(?:[ \t]|$)/;
const END = /^>{7}(?:[ \t]|$)/;
const BASE = /^\|{7}(?:[ \t]|$)/;
const SEPARATOR = /^={7}(?:[ \t]|$)/;
const SNIFF_BYTES = 8000;

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1" };
const git = (args, input) =>
  execFileSync("git", ["-c", `core.attributesFile=${devNull}`, ...args], {
    encoding: "utf8",
    input,
    env: GIT_ENV,
    maxBuffer: 1 << 28,
  });

const files = git(["ls-files", "-z", "--cached"]).split("\0").filter(Boolean);

// `git check-attr -z` prints path NUL attribute NUL value NUL for every path.
const notText = new Set();
if (files.length) {
  const fields = git(["check-attr", "-z", "--stdin", "text"], `${files.join("\0")}\0`).split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] === "unset") notText.add(fields[i]);
  }
}

const hits = [];
for (const file of files) {
  if (notText.has(file)) continue;
  let buf;
  try {
    if (!lstatSync(file).isFile()) continue; // symlinks and submodules
    buf = readFileSync(file);
  } catch {
    continue; // deleted in the working tree
  }
  if (buf.subarray(0, SNIFF_BYTES).includes(0)) continue;
  const text = buf.toString("utf8");
  const lines = (text.startsWith("\uFEFF") ? text.slice(1) : text).split("\n");
  let open = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    let kind = "";
    if (START.test(line)) {
      kind = "start";
      open = true;
    } else if (END.test(line)) {
      kind = "end";
      open = false;
    } else if (open && BASE.test(line)) {
      kind = "base";
    } else if (open && SEPARATOR.test(line)) {
      kind = "separator";
    }
    if (kind) hits.push(`${file}:${index + 1}: conflict ${kind} marker`);
  }
}

if (hits.length) {
  console.error(`merge conflict markers found:\n  ${hits.join("\n  ")}`);
  process.exit(1);
}
