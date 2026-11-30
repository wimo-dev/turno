#!/usr/bin/env node
// Measures what `npm install --global turno-cli@<version>` puts on disk.
//
//   node bench/install-size.mjs [--versions 0.1.1,0.2.0,0.6.3] [--out bench/results/<file>.json]
//
// Each version goes into its own empty prefix with an empty npm cache, a throwaway HOME and
// empty user and global npmrc files, so nothing from your own setup or an earlier run counts.
// Install scripts are not run (--ignore-scripts): the packages since 0.2.0 have none, and a
// measurement should not run third-party code. A version without an npm-shrinkwrap.json (before
// 0.2.0) resolves its dependency ranges to what the registry has today.
// Size is the sum of the file sizes under lib/node_modules (MiB, and MB in parentheses) and the
// disk usage `du -sk` reports for it (which varies by a few MiB between runs of the same tree on
// APFS; the file sizes do not); packages are the folders with a package.json under it,
// turno-cli included.

import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    versions: { type: "string", default: "0.1.1,0.2.0,0.6.3" },
    out: { type: "string" },
  },
});

const MIB = 1024 * 1024;
const startedAt = new Date();
const loadAtStart = loadavg().map((n) => Math.round(n * 100) / 100);
const npmVersion = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();

function osName() {
  if (platform() !== "darwin") return `${platform()} ${release()}`;
  return `macOS ${execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()}`;
}

function apparentBytes(dir) {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    total += st.isDirectory() ? apparentBytes(p) : st.size;
  }
  return total;
}

function measure(version) {
  const work = mkdtempSync(join(tmpdir(), "turno-install-size-"));
  try {
    for (const d of ["home", "cache", "prefix"]) mkdirSync(join(work, d));
    writeFileSync(join(work, "user.npmrc"), "");
    writeFileSync(join(work, "global.npmrc"), "");
    const env = {
      PATH: process.env.PATH,
      HOME: join(work, "home"),
      npm_config_cache: join(work, "cache"),
      npm_config_userconfig: join(work, "user.npmrc"),
      npm_config_globalconfig: join(work, "global.npmrc"),
      npm_config_update_notifier: "false",
    };
    const args = [
      "install",
      "--global",
      "--prefix",
      join(work, "prefix"),
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ];
    const began = Date.now();
    const out = execFileSync("npm", [...args, `turno-cli@${version}`], { env, encoding: "utf8" });
    const seconds = (Date.now() - began) / 1000;
    const modules = join(work, "prefix", "lib", "node_modules");
    const packages = packageDirs(modules);
    const installed = JSON.parse(readFileSync(join(modules, "turno-cli", "package.json"), "utf8")).version;
    if (installed !== version) throw new Error(`asked for ${version}, npm installed ${installed}`);
    const bytes = apparentBytes(modules);
    const diskKiB = Number(execFileSync("du", ["-sk", modules], { encoding: "utf8" }).split(/\s/)[0]);
    return {
      version,
      shrinkwrap: hasShrinkwrap(join(modules, "turno-cli")),
      packages,
      npmAdded: Number(/added (\d+) package/.exec(out)?.[1] ?? Number.NaN),
      bytes,
      mib: Math.round((bytes / MIB) * 10) / 10,
      mb: Math.round((bytes / 1e6) * 10) / 10,
      diskMiB: Math.round((diskKiB / 1024) * 10) / 10,
      seconds: Math.round(seconds * 10) / 10,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Folders with a package.json under a node_modules tree, nested ones included. */
function packageDirs(modules) {
  let count = 0;
  for (const name of readdirSync(modules)) {
    if (name.startsWith(".")) continue;
    const dirs = name.startsWith("@")
      ? readdirSync(join(modules, name)).map((n) => join(modules, name, n))
      : [join(modules, name)];
    for (const dir of dirs) {
      if (!lstatSync(dir).isDirectory()) continue;
      try {
        lstatSync(join(dir, "package.json"));
        count++;
      } catch {}
      try {
        count += packageDirs(join(dir, "node_modules"));
      } catch {}
    }
  }
  return count;
}

function hasShrinkwrap(dir) {
  try {
    lstatSync(join(dir, "npm-shrinkwrap.json"));
    return true;
  } catch {
    return false;
  }
}

const rows = values.versions.split(",").map((v) => measure(v.trim()));
const result = {
  version: 1,
  kind: "turno-cli-install-size",
  startedAt: startedAt.toISOString(),
  startedAtMonterrey: startedAt.toLocaleString("sv-SE", { timeZone: "America/Monterrey" }),
  finishedAt: new Date().toISOString(),
  command: `node bench/install-size.mjs --versions ${values.versions}`,
  install: "npm install --global --prefix <empty dir> --ignore-scripts --no-audit --no-fund turno-cli@<version>",
  machine: {
    cpu: cpus()[0]?.model,
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
    os: osName(),
  },
  loadAverageAtStart: loadAtStart,
  node: process.version,
  npm: npmVersion,
  rows,
};

for (const r of rows)
  console.log(
    `turno-cli ${r.version}: ${r.mib} MiB (${r.mb} MB), ${r.diskMiB} MiB on disk, ${r.packages} packages${r.shrinkwrap ? ", shrinkwrap" : ""}`,
  );
if (values.out) writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
