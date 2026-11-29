// Fails when shipped source uses JavaScript syntax that the oldest supported Node (the `engines`
// floor, 22.11) does not parse. Such code still runs on a newer local Node, so only CI's Node 22
// jobs would see it, as a module that fails to load. Checked: regular expression modifier groups
// such as `(?i:...)` (V8 12.5, Node 23) and RegExp.escape (Node 24).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const RULES = [
  { what: "a regular expression modifier group like (?i:...)", re: /\(\?(?:[ims]+(?:-[ims]*)?|-[ims]+):/ },
  { what: "RegExp.escape", re: /\bRegExp\.escape\b/ },
];
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "packages"], {
  encoding: "utf8",
})
  .split("\n")
  .filter((f) => /^packages\/[^/]+\/src\/.*\.(ts|mts|js|mjs)$/.test(f));
const bad = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  text.split("\n").forEach((line, i) => {
    for (const rule of RULES) if (rule.re.test(line)) bad.push(`${file}:${i + 1}: ${rule.what}`);
  });
}
if (bad.length) {
  console.error(`syntax that Node 22 does not parse:\n  ${bad.join("\n  ")}`);
  process.exit(1);
}
