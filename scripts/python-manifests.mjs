/**
 * A file that names Python packages to install: requirements and constraints files of any name,
 * any .txt or .in file under a `requirements/` folder, and the project and lock files of pip,
 * Pipenv, Poetry, uv and conda. The REUSE lint's tools are the only Python packages this
 * repository uses, in scripts/reuse-requirements.*, and only in CI.
 *
 * `node scripts/python-manifests.mjs` (part of `pnpm check:guards`, which the build job runs on
 * every pull request, docs-only ones included) fails when a tracked file other than those two is a
 * Python manifest by name, or a .txt or .in file whose every line is a requirement, which a
 * dependency reader may also take for one; and when the two pin different versions of reuse.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const PYTHON_MANIFEST =
  /(^|\/)(requirements\/(?:[^/]+\/)*[^/]+\.(txt|in)|[^/]*requirements[^/]*\.(txt|in)|[^/]*constraints[^/]*\.txt|[^/]*\.pip|pyproject\.toml|setup\.(py|cfg)|Pipfile(\.lock)?|poetry\.lock|uv\.lock|pylock[^/]*\.toml|environment\.ya?ml)$/i;

/** The two files of the REUSE lint's tools: the input and its hash-pinned compile. */
export const REUSE_REQUIREMENTS = ["scripts/reuse-requirements.in", "scripts/reuse-requirements.txt"];

// A requirement line: a name with extras, versions and markers, or a name @ URL; or an option
// pip reads in a requirements file.
const OPERATOR = "(?:===|==|~=|!=|<=|>=|<|>)";
const VERSIONS = `\\(?\\s*${OPERATOR}\\s*[^\\s,;()]+(?:\\s*,\\s*${OPERATOR}\\s*[^\\s,;()]+)*\\s*\\)?`;
const REQUIREMENT = new RegExp(
  `^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\\s*\\[[^\\]]*\\])?\\s*(?:${VERSIONS}|@\\s*\\S+)?\\s*(?:;.*)?(?:\\s+--hash=\\S+)*$`,
);
const OPTION = /^(?:-[rceif]\s*\S+|--[a-z][a-z-]*(?:[=\s]\S.*)?)$/;

/** Whether every line of `text` (comments and continuations aside) reads as a requirement. */
export function looksLikeRequirements(text) {
  const lines = text
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, "").trim())
    .filter(Boolean);
  return lines.length > 0 && lines.every((line) => REQUIREMENT.test(line) || OPTION.test(line));
}

/** Of `files`, the ones a dependency reader may take for Python manifests. */
export function pythonManifests(files, read) {
  return files.filter(
    (file) => PYTHON_MANIFEST.test(file) || (/\.(txt|in)$/i.test(file) && looksLikeRequirements(read(file))),
  );
}

/** The version of reuse each of the two files pins, which must be the same. */
export function reusePins(input, compiled) {
  const pin = (text) => [...text.matchAll(/^reuse==(\S+?)(?:\s|$)/gm)].map((m) => m[1]);
  const [a, b] = [pin(input), pin(compiled)];
  if (a.length !== 1 || b.length !== 1 || a[0] !== b[0])
    throw new Error(
      `${REUSE_REQUIREMENTS[0]} pins reuse ${a.join(", ") || "nowhere"}, ${REUSE_REQUIREMENTS[1]} ${b.join(", ") || "nowhere"}: compile the .txt again from the .in`,
    );
  return a[0];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = new URL("../", import.meta.url);
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const found = pythonManifests(files, (file) => readFileSync(new URL(file, root), "utf8")).sort();
  if (found.join("\n") !== REUSE_REQUIREMENTS.join("\n")) {
    console.error(
      `Python manifests: ${found.join(", ") || "none"}. Only ${REUSE_REQUIREMENTS.join(" and ")} may name Python packages: they are the REUSE lint's tools, allowed by name in dependency review and never shipped.`,
    );
    process.exit(1);
  }
  const [input, compiled] = REUSE_REQUIREMENTS.map((file) => readFileSync(new URL(file, root), "utf8"));
  try {
    reusePins(input, compiled);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
