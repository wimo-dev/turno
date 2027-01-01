import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installedNativeProblems, loadInstalledNative, main } from "./native-installed.mjs";

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const NATIVE = "turno-browser-native-linux-x64";
const LINUX_X64 = { platform: "linux", arch: "x64" };
const script = join(dirname(fileURLToPath(import.meta.url)), "native-installed.mjs");

function write(file, content, mode) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode) chmodSync(file, mode);
}

/**
 * A global install as a package manager lays it out: turno-browser under <prefix>/node_modules,
 * its native package nested in its node_modules (npm) or beside it (`hoisted`, as bun and yarn
 * do), and the dist/native.json its prepack wrote. Each option breaks one thing.
 */
function install({
  version = "1.2.3",
  nativeVersion = version,
  declared = version,
  hoisted = false,
  native = true,
  helper = "turno-input bytes",
  helperMode = 0o755,
  addon = "addon bytes",
  manifest,
} = {}) {
  const prefix = realpathSync(mkdtempSync(join(tmpdir(), "native-installed-")));
  const browser = join(prefix, "node_modules", "turno-browser");
  write(
    join(browser, "package.json"),
    JSON.stringify({ name: "turno-browser", version, optionalDependencies: declared ? { [NATIVE]: declared } : {} }),
  );
  const dir = hoisted ? join(prefix, "node_modules", NATIVE) : join(browser, "node_modules", NATIVE);
  if (native) {
    write(join(dir, "package.json"), JSON.stringify({ name: NATIVE, version: nativeVersion }));
    if (helper) write(join(dir, "bin", "turno-input"), helper, helperMode);
    if (addon) write(join(dir, "turno-native.node"), addon);
  }
  const recorded =
    manifest === undefined
      ? {
          "turno-input": { "linux-x64": { version, sha256: sha256("turno-input bytes") } },
          "turno-native": { "linux-x64": { version, sha256: sha256("addon bytes") } },
        }
      : manifest;
  if (recorded !== null) write(join(browser, "dist", "native.json"), JSON.stringify(recorded));
  return { prefix, browser, dir };
}

function problems(opts, check = LINUX_X64) {
  const { prefix, browser } = install(opts);
  try {
    return installedNativeProblems(browser, { ...check, within: prefix }).problems;
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
}

test("an install that picked its native package, at its version, with what native.json records", () => {
  assert.deepEqual(problems(), []);
  // bun and yarn hoist it beside turno-browser: Node's resolution still finds it.
  assert.deepEqual(problems({ hoisted: true }), []);
  const { prefix, browser, dir } = install();
  try {
    const got = installedNativeProblems(browser, { ...LINUX_X64, within: prefix });
    assert.equal(got.target, "linux-x64");
    assert.equal(got.dir, dir);
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("the native package missing, at another version, or without the addon fails", () => {
  assert.deepEqual(problems({ native: false }), [`${NATIVE} is not installed where turno-browser@1.2.3 resolves it`]);
  const wrong = problems({ nativeVersion: "1.2.2" });
  assert.equal(wrong.length, 1);
  assert.match(wrong[0], new RegExp(`holds ${NATIVE}@1\\.2\\.2, not ${NATIVE}@1\\.2\\.3$`));
  assert.deepEqual(problems({ addon: null }), [`${NATIVE}@1.2.3 has no turno-native.node`]);
  assert.deepEqual(problems({ helper: null }), [`${NATIVE}@1.2.3 has no bin/turno-input`]);
  assert.deepEqual(problems({ helperMode: 0o644 }), [`${NATIVE}@1.2.3: bin/turno-input is not executable`]);
  assert.deepEqual(problems({ declared: null }), [`turno-browser@1.2.3 declares ${NATIVE} nowhere, not 1.2.3`]);
});

test("a dist/native.json that does not record the package's bytes at this version fails", () => {
  assert.deepEqual(problems({ manifest: null }), ["turno-browser has no dist/native.json"]);
  // What the prepack writes when nothing was staged: the 0.31 packages, which carried no addon.
  assert.deepEqual(problems({ manifest: { "turno-input": {}, "turno-native": {} } }), [
    "dist/native.json records no turno-input for linux-x64",
    "dist/native.json records no turno-native for linux-x64",
  ]);
  const input = { "linux-x64": { version: "1.2.3", sha256: sha256("turno-input bytes") } };
  assert.deepEqual(problems({ manifest: { "turno-input": input } }), [
    "dist/native.json records no turno-native for linux-x64",
  ]);
  assert.deepEqual(
    problems({
      manifest: { "turno-input": input, "turno-native": { "linux-x64": { version: "1.2.2", sha256: "0" } } },
    }),
    ["dist/native.json records turno-native 1.2.2, not 1.2.3"],
  );
  assert.deepEqual(problems({ addon: "other addon bytes" }), [
    `dist/native.json records turno-native as ${sha256("addon bytes")}, the package carries ${sha256("other addon bytes")}`,
  ]);
});

test("a native package outside the install's folder fails, and a platform without one has nothing to check", () => {
  const { prefix, browser, dir } = install({ native: false });
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "native-elsewhere-")));
  try {
    write(join(elsewhere, "package.json"), JSON.stringify({ name: NATIVE, version: "1.2.3" }));
    write(join(elsewhere, "bin", "turno-input"), "turno-input bytes", 0o755);
    write(join(elsewhere, "turno-native.node"), "addon bytes");
    mkdirSync(dirname(dir), { recursive: true });
    symlinkSync(elsewhere, dir);
    const got = installedNativeProblems(browser, { ...LINUX_X64, within: prefix });
    assert.deepEqual(got.problems, [`${NATIVE} resolved to ${elsewhere}, outside ${prefix}`]);
    assert.deepEqual(installedNativeProblems(browser, { platform: "darwin", arch: "arm64", within: prefix }), {
      problems: [],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

/** An installed dist/native.js and dist/native-core.js that answer as told. */
function loader({ helper, addon, source = "native", reason }) {
  const prefix = realpathSync(mkdtempSync(join(tmpdir(), "native-loader-")));
  write(
    join(prefix, "dist", "native.js"),
    `export const nativeHelper = () => (${JSON.stringify(helper)});\nexport const nativeAddon = () => (${JSON.stringify(addon)});\n`,
  );
  write(
    join(prefix, "dist", "native-core.js"),
    `export const loadPlanners = (o) => { if (o?.packageOnly !== true) throw new Error("not packageOnly"); };\nexport const plannerSource = () => ${JSON.stringify(source)};\nexport const plannerReason = () => ${JSON.stringify(reason)};\n`,
  );
  return prefix;
}

const OK = { state: "ok", target: "linux-x64", path: "/p", version: "1.2.3", sha256: "s" };

test("the installed loader: turno-input checks out and the addon loads with its planners", async () => {
  const at = (opts) => loader({ helper: OK, addon: OK, ...opts });
  const { lines } = await loadInstalledNative(at({}), { version: "1.2.3" });
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^ok captcha addon 1\.2\.3 \(linux-x64\) at \/p, sha256 s, loaded$/);
  await assert.rejects(
    loadInstalledNative(
      at({ helper: { state: "absent", reason: "turno-browser-native-linux-x64 is not installed" } }),
      {
        version: "1.2.3",
      },
    ),
    /turno-input is absent: turno-browser-native-linux-x64 is not installed/,
  );
  await assert.rejects(loadInstalledNative(at({}), { version: "1.2.4" }), /turno-input 1\.2\.3 is not 1\.2\.4/);
  const noAddon = { state: "absent", reason: "this turno-browser build records no turno-native digest" };
  await assert.rejects(
    loadInstalledNative(at({ addon: noAddon }), { version: "1.2.3" }),
    /the captcha addon is absent/,
  );
  // The release smoke of a build from before the addon accepts that, and only that.
  const { lines: old } = await loadInstalledNative(at({ addon: noAddon }), { version: "1.2.3", addonOptional: true });
  assert.match(old[1], /records no captcha addon/);
  await assert.rejects(
    loadInstalledNative(at({ addon: { state: "mismatch", reason: "has no turno-native.node" } }), {
      version: "1.2.3",
      addonOptional: true,
    }),
    /the captcha addon is mismatch: has no turno-native.node/,
  );
  await assert.rejects(
    loadInstalledNative(at({ source: "TS", reason: "no native build for this platform" }), { version: "1.2.3" }),
    /the captcha addon did not load: no native build for this platform/,
  );
});

/** The command, run in process as on `check`'s machine: its exit code and what it printed. */
async function command(argv, check = LINUX_X64) {
  const out = [];
  const err = [];
  const code = await main(argv, { ...check, log: (l) => out.push(l), error: (l) => err.push(l) });
  return { code, out, err };
}

test("the command fails on a native package problem before loading anything, on any machine", async () => {
  // No dist/native.js in this install: a load would fail with another message.
  const { prefix, browser } = install({ addon: null });
  try {
    const got = await command([browser, "--within", prefix]);
    assert.equal(got.code, 1);
    assert.deepEqual(got.out, []);
    assert.deepEqual(got.err, [`native: ${NATIVE}@1.2.3 has no turno-native.node`]);
    assert.deepEqual(await command([browser, "--within", prefix], { platform: "darwin", arch: "arm64" }), {
      code: 0,
      out: ["ok no native package for darwin-arm64"],
      err: [],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
  assert.equal((await command([])).code, 2);
  assert.throws(
    () => execFileSync(process.execPath, [script], { stdio: "pipe" }),
    (e) => e.status === 2 && /usage: native-installed\.mjs/.test(e.stderr.toString()),
  );
});

test("a turno-browser packed with nothing staged says how to stage it", async () => {
  const { prefix, browser } = install({ manifest: { "turno-input": {}, "turno-native": {} } });
  try {
    const { code, err } = await command([browser, "--within", prefix]);
    assert.equal(code, 1);
    assert.match(err.at(-1), /native-dist\.mjs stage <folder> --target linux-x64 --from-build/);
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

/** The installed loader of `browser`, answering with the given paths for turno-input and the addon. */
function stubLoader(browser, { helperPath, addonPath, addon = "ok" }) {
  const helper = { state: "ok", target: "linux-x64", path: helperPath, version: "1.2.3", sha256: "h" };
  const answer =
    addon === "ok"
      ? { state: "ok", target: "linux-x64", path: addonPath, version: "1.2.3", sha256: "a" }
      : { state: "mismatch", target: "linux-x64", reason: addon };
  write(
    join(browser, "dist", "native.js"),
    `export const nativeHelper = () => (${JSON.stringify(helper)});\nexport const nativeAddon = () => (${JSON.stringify(answer)});\n`,
  );
  write(
    join(browser, "dist", "native-core.js"),
    'export const loadPlanners = () => {};\nexport const plannerSource = () => "native";\nexport const plannerReason = () => undefined;\n',
  );
}

test("the command passes only when the loader ran the copies of the package it checked", async () => {
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "native-elsewhere-")));
  write(join(elsewhere, "turno-input"), "turno-input bytes", 0o755);
  write(join(elsewhere, "turno-native.node"), "addon bytes");
  try {
    for (const [name, paths, want] of [
      ["both from the package", {}, undefined],
      ["turno-input from elsewhere", { helperPath: join(elsewhere, "turno-input") }, "turno-input"],
      ["the addon from elsewhere", { addonPath: join(elsewhere, "turno-native.node") }, "the captcha addon"],
    ]) {
      const { prefix, browser, dir } = install();
      try {
        stubLoader(browser, {
          helperPath: join(dir, "bin", "turno-input"),
          addonPath: join(dir, "turno-native.node"),
          ...paths,
        });
        const got = await command([browser, "--within", prefix]);
        assert.equal(got.code, want ? 1 : 0, name);
        assert.equal(got.out.length, 3, name);
        if (want)
          assert.match(got.err[0], new RegExp(`^native: ${want} loaded from ${elsewhere}/.*, not from ${dir}$`));
        else assert.deepEqual(got.err, [], name);
      } finally {
        rmSync(prefix, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("what passed is printed before a later failure", async () => {
  const { prefix, browser, dir } = install();
  try {
    stubLoader(browser, { helperPath: join(dir, "bin", "turno-input"), addon: "has no turno-native.node" });
    const got = await command([browser, "--within", prefix]);
    assert.equal(got.code, 1);
    assert.match(got.out[0], /^ok turno-browser-native-linux-x64@1\.2\.3 at /);
    assert.match(got.out[1], /^ok turno-input 1\.2\.3 \(linux-x64\) at /);
    assert.deepEqual(got.err, ["native: the captcha addon is mismatch: has no turno-native.node"]);
    // The release smoke's call prints the same way, through its own line callback.
    const seen = [];
    await assert.rejects(
      loadInstalledNative(browser, { version: "1.2.3", addonOptional: true, onLine: (l) => seen.push(l) }),
      /the captcha addon is mismatch/,
    );
    assert.equal(seen.length, 1);
    assert.match(seen[0], /^ok turno-input /);
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});
