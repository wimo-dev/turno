#!/usr/bin/env node
// The turno-input helpers in the npm packages turno-browser-native-<target> (release.yml).
//   node scripts/native-dist.mjs stage <folder>      copy each target's build into its package
//   node scripts/native-dist.mjs stage <folder> --target <target> --from-build
//                                                   one target, from the build even when npm has it
//                                                   (the install smoke, install.yml)
//   node scripts/native-dist.mjs manifest <dir>      write <dir>/dist/native.json (turno-browser's prepack)
//   node scripts/native-dist.mjs manifest <dir> --require   the same, failing unless every target is staged
// <folder> holds one folder per target, turno-input-<target>/, as the native job uploads it:
// turno-input, its .sha256 and THIRD_PARTY_LICENSES.txt. stage checks the digest, the size and
// that it is a 64-bit ELF for that target's machine, then writes bin/turno-input (mode 755) and
// the licenses into packages/browser-native-<target>/. A target whose package is already on npm
// at that version (a release that stopped after publishing it, run again) is staged from npm's
// tarball instead, so turno-browser records the bytes users get; the folder then needs no build
// for it. manifest records, per staged target, the package version and the binary's digest;
// turno-browser allows a binary only when both match (src/native.ts). release-plan.mjs calls
// checkPacked() on the tarballs it packed, so a native package without its binary, or a
// turno-browser whose native.json does not record every native package it depends on with the
// bytes of that version, never reaches npm.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TARGETS = ["linux-x64", "linux-arm64"];
export const BROWSER = "turno-browser";
/** The same limit as every package (pack-check.mjs). */
export const MAX_BYTES = 20 * 1024 * 1024;
const root = fileURLToPath(new URL("..", import.meta.url));

export const packageName = (target) => `${BROWSER}-native-${target}`;
export const packageDir = (target, base = root) => join(base, "packages", `browser-native-${target}`);
export const targetOf = (name) => TARGETS.find((t) => packageName(t) === name);
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
/** The ELF e_machine of each target: EM_X86_64 and EM_AARCH64. */
const MACHINE = { "linux-x64": 62, "linux-arm64": 183 };
/** The captcha addon's file inside a native package, as its package.json lists it. */
export const ADDON = "turno-native.node";

/** Why `addon` cannot be the captcha addon of `target`, or undefined: a shared object of that machine. */
export function addonProblem(addon, target) {
  if (addon.length > MAX_BYTES) return `${addon.length} bytes, over ${MAX_BYTES}`;
  if (addon.length < 20 || addon.subarray(0, 4).toString("latin1") !== "\x7fELF") return "not an ELF file";
  if (addon[4] !== 2 || addon[5] !== 1) return "not a 64-bit little-endian ELF file";
  const machine = addon.readUInt16LE(18);
  if (machine !== MACHINE[target]) return `built for ELF machine ${machine}, not ${MACHINE[target]} (${target})`;
  if ((addon.readUInt16LE(16) & 0xff) !== 3) return "not a shared object (ET_DYN)";
  return undefined;
}

/** Why `bin` cannot be the turno-input of `target`, or undefined. */
export function binaryProblem(bin, target) {
  if (bin.length > MAX_BYTES) return `${bin.length} bytes, over ${MAX_BYTES}`;
  if (bin.length < 20 || bin.subarray(0, 4).toString("latin1") !== "\x7fELF") return "not an ELF file";
  // EI_CLASS 2 is 64-bit and EI_DATA 1 little-endian, as both targets are; then e_machine.
  if (bin[4] !== 2 || bin[5] !== 1) return "not a 64-bit little-endian ELF file";
  const machine = bin.readUInt16LE(18);
  if (machine !== MACHINE[target]) return `built for ELF machine ${machine}, not ${MACHINE[target]} (${target})`;
  return undefined;
}

const fetched = new Map();
/**
 * The tarball npm serves for name@version, downloaded once into a temporary folder, or
 * undefined when that version is not on npm. npm checks it against the registry's integrity.
 */
export function npmTarball(name, version) {
  const key = `${name}@${version}`;
  if (fetched.has(key)) return fetched.get(key);
  let found;
  try {
    execFileSync("npm", ["view", key, "version"], { stdio: ["ignore", "pipe", "ignore"] });
    found = true;
  } catch {
    found = false; // E404: not published
  }
  let file;
  if (found) {
    const dir = mkdtempSync(join(tmpdir(), "turno-native-npm-"));
    const report = execFileSync("npm", ["pack", key, "--pack-destination", dir, "--json"], { encoding: "utf8" });
    file = join(dir, JSON.parse(report.slice(report.indexOf("[")))[0].filename);
  }
  fetched.set(key, file);
  return file;
}

/**
 * Put each target's binary and licenses into its package: from npm when that version of the
 * package is already published (`published` gives its tarball), else from the build in `from`,
 * after checking its digest. Either way the binary must fit the target. `targets` limits it to
 * those targets: the install smoke stages the one its machine built.
 */
export function stage(from, base = root, { published = npmTarball, targets = TARGETS } = {}) {
  for (const target of targets) {
    if (!TARGETS.includes(target)) throw new Error(`${target} is not a native target (${TARGETS.join(", ")})`);
    const dir = packageDir(target, base);
    const { version } = readJson(join(dir, "package.json"));
    const tarball = published(packageName(target), version);
    let bin;
    let licenses;
    let source;
    if (tarball) {
      bin = fromTarball(tarball, "bin/turno-input")?.bytes;
      licenses = fromTarball(tarball, "THIRD_PARTY_LICENSES.txt")?.bytes;
      if (!bin || !licenses)
        throw new Error(`${packageName(target)}@${version} on npm has no bin/turno-input or no licenses`);
      source = "npm";
    } else {
      const src = join(from, `turno-input-${target}`);
      if (!existsSync(join(src, "turno-input"))) throw new Error(`${target}: no build in ${src}`);
      bin = readFileSync(join(src, "turno-input"));
      const want = readFileSync(join(src, "turno-input.sha256"), "utf8").trim().split(/\s+/)[0];
      if (sha256(bin) !== want) throw new Error(`${target}: turno-input does not have the digest its build recorded`);
      licenses = readFileSync(join(src, "THIRD_PARTY_LICENSES.txt"));
      source = "this build";
    }
    const problem = binaryProblem(bin, target);
    if (problem) throw new Error(`${target}: turno-input is ${problem}`);
    // The captcha addon, from the same build: a package that lists it ships it or does not publish.
    let addon;
    if (source === "npm") {
      addon = fromTarball(tarball, ADDON)?.bytes;
    } else {
      // Inside the build folder the native job uploaded, with the digest that job took after it
      // loaded the addon: a download that lost or reshaped the folder fails here, not at npm.
      const src = join(from, `turno-input-${target}`);
      const file = join(src, ADDON);
      if (!existsSync(file)) throw new Error(`${target}: no ${ADDON} in ${src}`);
      addon = readFileSync(file);
      const recorded = join(src, `${ADDON}.sha256`);
      if (!existsSync(recorded)) throw new Error(`${target}: no ${ADDON}.sha256 in ${src}`);
      const want = readFileSync(recorded, "utf8").trim().split(/\s+/)[0];
      if (sha256(addon) !== want) throw new Error(`${target}: ${ADDON} does not have the digest its build recorded`);
    }
    if (addon) {
      const why = addonProblem(addon, target);
      if (why) throw new Error(`${target}: ${ADDON} is ${why}`);
    }
    if (bin.length + licenses.length + (addon?.length ?? 0) > MAX_BYTES)
      throw new Error(`${target}: native files exceed 20 MiB`);
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "turno-input"), bin);
    chmodSync(join(dir, "bin", "turno-input"), 0o755);
    writeFileSync(join(dir, "THIRD_PARTY_LICENSES.txt"), licenses);
    if (addon) writeFileSync(join(dir, ADDON), addon);
    console.log(
      `staged ${packageName(target)}@${version} from ${source}: ${bin.length} bytes, sha256 ${sha256(bin)}${addon ? `, addon ${addon.length} bytes, sha256 ${sha256(addon)}` : ", no addon"}`,
    );
  }
}

/** The prepack records each staged binary independently. Local builds can have just one. */
export function manifestFor(base = root, { require = false } = {}) {
  const manifest = { "turno-input": {}, "turno-native": {} };
  for (const target of TARGETS) {
    const dir = packageDir(target, base);
    const bin = join(dir, "bin", "turno-input");
    if (!existsSync(bin)) {
      if (require) throw new Error(`${packageName(target)} has no staged bin/turno-input`);
      continue;
    }
    const bytes = readFileSync(bin);
    const problem = binaryProblem(bytes, target);
    if (problem) throw new Error(`${target}: bin/turno-input is ${problem}`);
    manifest["turno-input"][target] = { version: readJson(join(dir, "package.json")).version, sha256: sha256(bytes) };
    const addon = join(dir, ADDON);
    if (existsSync(addon)) {
      const got = readFileSync(addon);
      const why = addonProblem(got, target);
      if (why) throw new Error(`${target}: ${ADDON} is ${why}`);
      manifest["turno-native"][target] = { version: readJson(join(dir, "package.json")).version, sha256: sha256(got) };
    } else if (require) throw new Error(`${packageName(target)} has no staged ${ADDON}`);
  }
  return manifest;
}

/** Extract one file of a tarball: its bytes and mode, or undefined when it is not there. */
function fromTarball(tarball, file) {
  const tmp = mkdtempSync(join(tmpdir(), "turno-native-"));
  try {
    const listing = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split("\n");
    if (!listing.includes(`package/${file}`)) return undefined;
    execFileSync("tar", ["-xzf", tarball, "-C", tmp, `package/${file}`]);
    const at = join(tmp, "package", file);
    return { bytes: readFileSync(at), mode: statSync(at).mode & 0o777 };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Problems with the packed tarballs of a release plan ([{ name, version, tarball }] in `out`):
 * a native package without an executable bin/turno-input that fits its target, or without its
 * licenses; and a turno-browser whose dist/native.json does not record, for every native package
 * in its optionalDependencies, the binary of that version: the one packed in this plan, else the
 * one already on npm (`published`). A version neither packs nor npm has is a problem too.
 */
export function checkPacked(out, plan, { published = npmTarball } = {}) {
  const problems = [];
  const natives = new Map();
  for (const p of plan) {
    const target = targetOf(p.name);
    if (!target) continue;
    const tarball = join(out, p.tarball);
    const bin = fromTarball(tarball, "bin/turno-input");
    if (!bin) {
      problems.push(`${p.tarball} has no bin/turno-input`);
      continue;
    }
    if (bin.mode !== 0o755) problems.push(`${p.tarball}: bin/turno-input has mode ${bin.mode.toString(8)}, not 755`);
    const problem = binaryProblem(bin.bytes, target);
    if (problem) problems.push(`${p.tarball}: bin/turno-input is ${problem}`);
    if (!fromTarball(tarball, "THIRD_PARTY_LICENSES.txt"))
      problems.push(`${p.tarball} has no THIRD_PARTY_LICENSES.txt`);
    // The captcha addon the package lists: a release that lists it without shipping it is refused.
    const addon = fromTarball(tarball, ADDON);
    if (!addon) problems.push(`${p.tarball} has no ${ADDON}`);
    else {
      const why = addonProblem(addon.bytes, target);
      if (why) problems.push(`${p.tarball}: ${ADDON} is ${why}`);
    }
    natives.set(target, {
      version: p.version,
      sha256: sha256(bin.bytes),
      ...(addon ? { addon: sha256(addon.bytes) } : {}),
      where: "the plan packs",
    });
  }
  const browser = plan.find((p) => p.name === BROWSER);
  if (!browser) {
    if (natives.size) problems.push(`the plan has native packages without ${BROWSER}, which records their digests`);
    return problems;
  }
  const manifest = fromTarball(join(out, browser.tarball), "package.json");
  const optional = manifest ? (JSON.parse(manifest.bytes.toString("utf8")).optionalDependencies ?? {}) : {};
  const needed = TARGETS.filter((t) => packageName(t) in optional);
  for (const t of natives.keys())
    if (!needed.includes(t))
      problems.push(`${browser.tarball} does not depend on ${packageName(t)}, which the plan packs`);
  const file = fromTarball(join(out, browser.tarball), "dist/native.json");
  const native = file && JSON.parse(file.bytes.toString("utf8"));
  const recorded = native?.["turno-input"];
  if (!recorded) return [...problems, `${browser.tarball} has no dist/native.json`];
  // The addon's record, compared the same way: a drift here would hand every user the twins.
  const recordedAddon = native?.["turno-native"];
  if (natives.size && !recordedAddon)
    return [...problems, `${browser.tarball} records no ${ADDON} for the native packages the plan packs`];
  for (const target of TARGETS) {
    const got = recorded[target];
    if (!needed.includes(target)) {
      if (got) problems.push(`${browser.tarball} records ${target}, a package it does not depend on`);
      continue;
    }
    const version = optional[packageName(target)];
    let want = natives.get(target);
    if (!want) {
      const tarball = published(packageName(target), version);
      const bin = tarball && fromTarball(tarball, "bin/turno-input");
      if (bin) want = { version, sha256: sha256(bin.bytes), where: "npm has" };
    }
    if (!want) problems.push(`${packageName(target)}@${version} is neither in the plan nor on npm with its binary`);
    else if (!got) problems.push(`${browser.tarball} does not record ${target}`);
    else if (got.sha256 !== want.sha256 || got.version !== want.version || want.version !== browser.version)
      problems.push(
        `${browser.tarball} records ${target} as ${got.version} ${got.sha256}, ${want.where} ${want.version} ${want.sha256}`,
      );
    // Every package the plan packs carries the addon, so its record must match the packed bytes.
    const packedAddon = natives.get(target)?.addon;
    if (packedAddon) {
      const gotAddon = recordedAddon?.[target];
      if (!gotAddon) problems.push(`${browser.tarball} does not record ${ADDON} for ${target}`);
      else if (gotAddon.sha256 !== packedAddon || gotAddon.version !== version)
        problems.push(
          `${browser.tarball} records ${ADDON} for ${target} as ${gotAddon.version} ${gotAddon.sha256}, the plan packs ${version} ${packedAddon}`,
        );
    }
  }
  return problems;
}

function main(argv) {
  const [cmd, arg, ...rest] = argv;
  if (cmd === "stage" && arg) {
    const at = rest.indexOf("--target");
    if (rest.filter((a) => a === "--target").length > 1) throw new Error("--target given more than once");
    if (at !== -1 && !rest[at + 1]) throw new Error("--target needs a target");
    const known = rest.filter((a, i) => a !== "--from-build" && a !== "--target" && rest[i - 1] !== "--target");
    if (known.length) throw new Error(`unknown arguments: ${known.join(" ")}`);
    return stage(resolve(arg), root, {
      ...(rest.includes("--from-build") ? { published: () => undefined } : {}),
      ...(at !== -1 ? { targets: [rest[at + 1]] } : {}),
    });
  }
  if (cmd === "manifest" && arg) {
    const manifest = manifestFor(root, { require: rest.includes("--require") });
    mkdirSync(join(resolve(arg), "dist"), { recursive: true });
    writeFileSync(join(resolve(arg), "dist", "native.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    for (const [key, entries] of Object.entries(manifest))
      console.log(`dist/native.json: ${key} for ${Object.keys(entries).join(", ") || "no targets"}`);
    return;
  }
  console.error(
    "usage: native-dist.mjs stage <folder> [--target <target>] [--from-build] | manifest <package dir> [--require]",
  );
  process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`native-dist: ${err.message}`);
    process.exit(1);
  }
}
