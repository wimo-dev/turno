#!/usr/bin/env node
// The native package an installed turno-browser picked, and the captcha addon it loads from it:
//
//   node scripts/native-installed.mjs <turno-browser folder> [--within <folder>]
//
// On linux-x64 and linux-arm64 it checks that the package of this machine
// (turno-browser-native-<target>) is where turno-browser resolves it, at turno-browser's own
// version, inside <folder> when given; that it carries bin/turno-input and the captcha addon; and
// that turno-browser's dist/native.json records both with that version and their bytes. Then it
// runs the installed turno-browser's own loader, as the release smoke does: turno-input checks out
// and the addon loads with its planners, from the package. On any other platform there is no
// native package and it says so. The install smoke (install-smoke.sh) runs it after each global
// install; the release smoke (release-smoke.mjs native) runs the loader part.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ADDON, TARGETS, packageName } from "./native-dist.mjs";

const HELPER = "bin/turno-input";
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const inside = (path, folder) => path === folder || path.startsWith(`${folder}${sep}`);

/**
 * What is wrong with the native package the turno-browser in `pkgDir` picked: an empty list when
 * nothing is. `target` is undefined on a platform with no native package; `dir` is the native
 * package's real folder when it resolved. `within`: a folder the package must be inside.
 */
export function installedNativeProblems(pkgDir, { platform = process.platform, arch = process.arch, within } = {}) {
  const real = realpathSync(pkgDir);
  const browser = readJson(join(real, "package.json"));
  if (browser.name !== "turno-browser") return { problems: [`${real} holds ${browser.name}, not turno-browser`] };
  const { version } = browser;
  const target = TARGETS.find((t) => t === `${platform}-${arch}`);
  if (!target) return { problems: [] };
  const name = packageName(target);
  const problems = [];
  const declared = browser.optionalDependencies?.[name];
  if (declared !== version)
    problems.push(`turno-browser@${version} declares ${name} ${declared ?? "nowhere"}, not ${version}`);
  // The resolution the installed loader makes: from turno-browser's real folder, as Node resolves
  // the module that asks (dist/native.js), so a pnpm store and a hoisted layout both count.
  let dir;
  try {
    dir = realpathSync(dirname(createRequire(join(real, "package.json")).resolve(`${name}/package.json`)));
  } catch {
    return { target, problems: [...problems, `${name} is not installed where turno-browser@${version} resolves it`] };
  }
  if (within && !inside(dir, realpathSync(within))) problems.push(`${name} resolved to ${dir}, outside ${within}`);
  const native = readJson(join(dir, "package.json"));
  if (native.name !== name || native.version !== version)
    problems.push(`${dir} holds ${native.name}@${native.version}, not ${name}@${version}`);
  const files = { "turno-input": join(dir, HELPER), "turno-native": join(dir, ADDON) };
  if (!existsSync(files["turno-input"])) problems.push(`${name}@${native.version} has no ${HELPER}`);
  else if ((statSync(files["turno-input"]).mode & 0o111) === 0)
    problems.push(`${name}@${native.version}: ${HELPER} is not executable`);
  if (!existsSync(files["turno-native"])) problems.push(`${name}@${native.version} has no ${ADDON}`);
  // dist/native.json, read here rather than through the loader: what it records for this target
  // must be this version and the bytes the package carries.
  const manifestFile = join(real, "dist", "native.json");
  if (!existsSync(manifestFile))
    return { target, dir, problems: [...problems, `turno-browser has no dist/native.json`] };
  const manifest = readJson(manifestFile);
  for (const [key, file] of Object.entries(files)) {
    const want = manifest[key]?.[target];
    if (!want) problems.push(`dist/native.json records no ${key} for ${target}`);
    else if (want.version !== version) problems.push(`dist/native.json records ${key} ${want.version}, not ${version}`);
    else if (existsSync(file) && want.sha256 !== sha256(file))
      problems.push(`dist/native.json records ${key} as ${want.sha256}, the package carries ${sha256(file)}`);
  }
  return { target, dir, problems };
}

/**
 * The installed turno-browser's own loader, as a user's install runs it: turno-input checks out at
 * `version`, and the captcha addon loads with its planners from the package, never a working
 * tree's build. The lines to print; throws on the first failure. `addonOptional` accepts a build
 * that records no addon (the release smoke of an older turno-browser).
 */
export async function loadInstalledNative(pkgDir, { version, addonOptional = false }) {
  const lines = [];
  const { nativeAddon, nativeHelper } = await import(pathToFileURL(join(pkgDir, "dist", "native.js")).href);
  const helper = nativeHelper();
  if (helper.state !== "ok") throw new Error(`turno-input is ${helper.state}: ${helper.reason}`);
  if (helper.version !== version) throw new Error(`turno-input ${helper.version} is not ${version}`);
  lines.push(`ok turno-input ${helper.version} (${helper.target}) at ${helper.path}, sha256 ${helper.sha256}`);
  // The captcha addon this install carries: found where the package manager put the package, and
  // loaded by the same loader the tools use. An addon which does not load, or that the loader
  // cannot find, fails here instead of falling back to the twins.
  const addon = nativeAddon();
  if (addonOptional && addon.state === "absent" && /records no turno-native digest/.test(addon.reason)) {
    lines.push(`ok this turno-browser build records no captcha addon (${addon.reason})`);
    return { lines, helper, addon };
  }
  if (addon.state !== "ok") throw new Error(`the captcha addon is ${addon.state}: ${addon.reason}`);
  // The tools' own loader, told to take nothing but the package's copy, so this is the path an
  // install runs and not a working tree's build.
  const core = await import(pathToFileURL(join(pkgDir, "dist", "native-core.js")).href);
  core.loadPlanners({ packageOnly: true });
  if (core.plannerSource() !== "native")
    throw new Error(`the captcha addon did not load: ${core.plannerReason() ?? "the twins were used"}`);
  lines.push(`ok captcha addon ${addon.version} (${addon.target}) at ${addon.path}, sha256 ${addon.sha256}, loaded`);
  return { lines, helper, addon };
}

async function main(argv) {
  const [pkgArg, ...rest] = argv;
  const at = rest.indexOf("--within");
  if (!pkgArg || (at !== -1 && !rest[at + 1]) || rest.length !== (at === -1 ? 0 : 2)) {
    console.error("usage: native-installed.mjs <turno-browser folder> [--within <folder>]");
    return 2;
  }
  const pkgDir = realpathSync(resolve(pkgArg));
  const within = at === -1 ? undefined : resolve(rest[at + 1]);
  const { version } = readJson(join(pkgDir, "package.json"));
  const { target, dir, problems } = installedNativeProblems(pkgDir, { within });
  for (const problem of problems) console.error(`native: ${problem}`);
  if (problems.length) return 1;
  if (!target) {
    console.log(`ok no native package for ${process.platform}-${process.arch}`);
    return 0;
  }
  console.log(`ok ${packageName(target)}@${version} at ${dir}, recorded in dist/native.json`);
  const { lines, helper, addon } = await loadInstalledNative(pkgDir, { version });
  for (const line of lines) console.log(line);
  // The loader ran the copies in the package checked above, not one found elsewhere.
  for (const [what, path] of [
    ["turno-input", helper.path],
    ["the captcha addon", addon.path],
  ])
    if (!inside(realpathSync(path), dir)) throw new Error(`${what} loaded from ${path}, not from ${dir}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    console.error(`native: ${err.message}`);
    process.exitCode = 1;
  }
}
