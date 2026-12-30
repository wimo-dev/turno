import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TARGETS, binaryProblem, checkPacked, manifestFor, packageDir, packageName, stage } from "./native-dist.mjs";

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const MACHINE = { "linux-x64": 62, "linux-arm64": 183 };

/**
 * A 64-bit little-endian ELF header for `target`'s machine, then a tag that makes each one distinct.
 * `kind` is e_type: 2 for the static turno-input, 3 for the shared captcha addon.
 */
function elf(target, tag = "", kind = 2) {
  const head = Buffer.alloc(64);
  head.write("\x7fELF", 0, "latin1");
  head[4] = 2;
  head[5] = 1;
  head.writeUInt16LE(kind, 16);
  head.writeUInt16LE(MACHINE[target], 18);
  return Buffer.concat([head, Buffer.from(`turno-input for ${target}${tag}`)]);
}

const nothingOnNpm = () => undefined;

/** A workspace with the two native packages, and a folder of builds as the native job uploads them. */
function fixture(version = "1.2.3") {
  const base = mkdtempSync(join(tmpdir(), "native-dist-"));
  const builds = join(base, "builds");
  for (const target of TARGETS) {
    mkdirSync(packageDir(target, base), { recursive: true });
    writeFileSync(
      join(packageDir(target, base), "package.json"),
      JSON.stringify({ name: packageName(target), version }),
    );
    build(builds, target, elf(target));
    buildAddon(builds, target, elf(target, " addon", 3));
  }
  return { base, builds };
}

/** The captcha addon's folder, as the release stages it beside the binary's. */
function buildAddon(builds, target, bytes) {
  const dir = join(builds, `turno-native-${target}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "turno-native.node"), bytes);
}

function build(builds, target, bytes) {
  const dir = join(builds, `turno-input-${target}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "turno-input"), bytes);
  writeFileSync(join(dir, "turno-input.sha256"), `${sha256(bytes)}  turno-input\n`);
  writeFileSync(join(dir, "THIRD_PARTY_LICENSES.txt"), "licenses\n");
}

/** A tarball named like pnpm pack's, holding `files` under package/: path -> [content, mode]. */
function tarball(out, name, version, files) {
  const tmp = mkdtempSync(join(tmpdir(), "native-tar-"));
  try {
    for (const [path, [content, mode]] of Object.entries(files)) {
      const at = join(tmp, "package", path);
      mkdirSync(join(at, ".."), { recursive: true });
      writeFileSync(at, content);
      chmodSync(at, mode ?? 0o644);
    }
    const file = `${name}-${version}.tgz`;
    execFileSync("tar", ["-czf", join(out, file), "-C", tmp, "package"]);
    return { name, version, tarball: file };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const nativeTarball = (out, target, version = "1.2.3", bytes = elf(target), addon = elf(target, " addon", 3)) =>
  tarball(out, packageName(target), version, {
    "bin/turno-input": [bytes, 0o755],
    "THIRD_PARTY_LICENSES.txt": ["licenses\n"],
    ...(addon ? { "turno-native.node": [addon] } : {}),
  });

/** turno-browser's tarball: its package.json with the two optional dependencies, and its native.json. */
function browserTarball(out, version, recorded, optional = true) {
  const optionalDependencies = optional ? Object.fromEntries(TARGETS.map((t) => [packageName(t), version])) : {};
  const files = { "package.json": [JSON.stringify({ name: "turno-browser", version, optionalDependencies })] };
  if (recorded) {
    const addons = Object.fromEntries(
      Object.entries(recorded).map(([target, r]) => [target, record(target, r.version, elf(target, " addon", 3))]),
    );
    files["dist/native.json"] = [JSON.stringify({ "turno-input": recorded, "turno-native": addons })];
  }
  return tarball(out, "turno-browser", version, files);
}

const record = (target, version = "1.2.3", bytes = elf(target)) => ({ version, sha256: sha256(bytes) });

const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
};

test("binaryProblem accepts a 64-bit ELF of the target's machine only", () => {
  assert.equal(binaryProblem(elf("linux-x64"), "linux-x64"), undefined);
  assert.equal(binaryProblem(elf("linux-arm64"), "linux-arm64"), undefined);
  assert.equal(binaryProblem(elf("linux-arm64"), "linux-x64"), "built for ELF machine 183, not 62 (linux-x64)");
  assert.equal(binaryProblem(Buffer.from("#!/bin/sh\necho hi there friend\n"), "linux-x64"), "not an ELF file");
  const narrow = elf("linux-x64");
  narrow[4] = 1;
  assert.equal(binaryProblem(narrow, "linux-x64"), "not a 64-bit little-endian ELF file");
  const big = Buffer.alloc(20 * 1024 * 1024 + 1);
  elf("linux-x64").copy(big);
  assert.equal(binaryProblem(big, "linux-x64"), "20971521 bytes, over 20971520");
});

test("stage copies each build into its package as an executable, and the manifest records it", () => {
  const { base, builds } = fixture();
  try {
    assert.deepEqual(manifestFor(base), { "turno-input": {}, "turno-native": {} });
    assert.throws(() => manifestFor(base, { require: true }), /has no staged bin\/turno-input/);
    quiet(() => stage(builds, base, { published: nothingOnNpm }));
    for (const target of TARGETS) {
      const bin = join(packageDir(target, base), "bin", "turno-input");
      assert.deepEqual(readFileSync(bin), elf(target));
      assert.equal(statSync(bin).mode & 0o777, 0o755);
      assert.equal(readFileSync(join(packageDir(target, base), "THIRD_PARTY_LICENSES.txt"), "utf8"), "licenses\n");
    }
    assert.deepEqual(manifestFor(base, { require: true }), {
      "turno-input": { "linux-x64": record("linux-x64"), "linux-arm64": record("linux-arm64") },
      "turno-native": {
        "linux-x64": record("linux-x64", "1.2.3", elf("linux-x64", " addon", 3)),
        "linux-arm64": record("linux-arm64", "1.2.3", elf("linux-arm64", " addon", 3)),
      },
    });
    for (const target of TARGETS)
      assert.deepEqual(readFileSync(join(packageDir(target, base), "turno-native.node")), elf(target, " addon", 3));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("stage refuses a build whose digest is wrong, one for the other machine, and a missing build", () => {
  const { base, builds } = fixture();
  try {
    writeFileSync(join(builds, "turno-input-linux-arm64", "turno-input"), elf("linux-arm64", " changed"));
    assert.throws(
      () => quiet(() => stage(builds, base, { published: nothingOnNpm })),
      /linux-arm64: turno-input does not have the digest/,
    );
    // The two artifacts swapped, each with its own digest.
    build(builds, "linux-arm64", elf("linux-x64"));
    assert.throws(
      () => quiet(() => stage(builds, base, { published: nothingOnNpm })),
      /linux-arm64: turno-input is built for ELF machine 62, not 183/,
    );
    rmSync(join(builds, "turno-input-linux-arm64"), { recursive: true });
    assert.throws(() => quiet(() => stage(builds, base, { published: nothingOnNpm })), /linux-arm64: no build in/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("stage takes a package already on npm from npm's tarball, so a release run again records what users get", () => {
  const { base, builds } = fixture();
  const out = mkdtempSync(join(tmpdir(), "native-npm-"));
  try {
    // arm64 reached npm in the run that stopped; this run rebuilt it with other bytes.
    const onNpm = nativeTarball(out, "linux-arm64", "1.2.3", elf("linux-arm64", " as published"));
    build(builds, "linux-arm64", elf("linux-arm64", " rebuilt"));
    const published = (name, version) =>
      name === packageName("linux-arm64") && version === "1.2.3" ? join(out, onNpm.tarball) : undefined;
    quiet(() => stage(builds, base, { published }));
    assert.deepEqual(
      readFileSync(join(packageDir("linux-arm64", base), "bin", "turno-input")),
      elf("linux-arm64", " as published"),
    );
    assert.deepEqual(readFileSync(join(packageDir("linux-x64", base), "bin", "turno-input")), elf("linux-x64"));
    // Both on npm: no build is needed at all.
    const x64 = nativeTarball(out, "linux-x64");
    rmSync(builds, { recursive: true });
    quiet(() =>
      stage(builds, base, {
        published: (name) => join(out, name === packageName("linux-x64") ? x64.tarball : onNpm.tarball),
      }),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("checkPacked accepts a plan whose turno-browser records exactly its native tarballs", () => {
  const out = mkdtempSync(join(tmpdir(), "native-out-"));
  try {
    const natives = TARGETS.map((t) => nativeTarball(out, t));
    const browser = browserTarball(out, "1.2.3", Object.fromEntries(TARGETS.map((t) => [t, record(t)])));
    assert.deepEqual(checkPacked(out, [...natives, browser], { published: nothingOnNpm }), []);
    // A release without turno-browser or the natives (turno-cli alone) has nothing to check.
    assert.deepEqual(checkPacked(out, [{ name: "turno-cli", version: "2.0.0", tarball: "x.tgz" }]), []);
    // A turno-browser from before the native packages depends on none and records none.
    const old = browserTarball(out, "0.27.1", {}, false);
    assert.deepEqual(checkPacked(out, [old], { published: nothingOnNpm }), []);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("checkPacked, on a release run again after the native packages reached npm, checks against npm's", () => {
  const out = mkdtempSync(join(tmpdir(), "native-out-"));
  const npm = mkdtempSync(join(tmpdir(), "native-npm-"));
  try {
    const published = Object.fromEntries(TARGETS.map((t) => [t, join(npm, nativeTarball(npm, t).tarball)]));
    const fromNpm = (name) => published[TARGETS.find((t) => packageName(t) === name)];
    const good = browserTarball(out, "1.2.3", Object.fromEntries(TARGETS.map((t) => [t, record(t)])));
    assert.deepEqual(checkPacked(out, [good], { published: fromNpm }), []);
    // What the prepack wrote when nothing was staged: refused, and it says why.
    const empty = browserTarball(out, "1.2.3", {});
    assert.deepEqual(checkPacked(out, [empty], { published: fromNpm }), [
      `${empty.tarball} does not record linux-x64`,
      `${empty.tarball} does not record linux-arm64`,
    ]);
    // Neither packed nor on npm.
    assert.deepEqual(checkPacked(out, [empty], { published: nothingOnNpm }), [
      `${packageName("linux-x64")}@1.2.3 is neither in the plan nor on npm with its binary`,
      `${packageName("linux-arm64")}@1.2.3 is neither in the plan nor on npm with its binary`,
    ]);
    // One on npm, the other packed now.
    const arm = nativeTarball(out, "linux-arm64");
    const mixed = browserTarball(out, "1.2.3", Object.fromEntries(TARGETS.map((t) => [t, record(t)])));
    assert.deepEqual(
      checkPacked(out, [arm, mixed], {
        published: (n) => (n === packageName("linux-x64") ? published["linux-x64"] : undefined),
      }),
      [],
    );
    // A record of the rebuilt bytes, not npm's.
    const rebuilt = browserTarball(out, "1.2.3", {
      "linux-x64": record("linux-x64", "1.2.3", elf("linux-x64", " rebuilt")),
      "linux-arm64": record("linux-arm64"),
    });
    assert.deepEqual(checkPacked(out, [rebuilt], { published: fromNpm }), [
      `${rebuilt.tarball} records linux-x64 as 1.2.3 ${sha256(elf("linux-x64", " rebuilt"))}, npm has 1.2.3 ${sha256(elf("linux-x64"))}`,
    ]);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(npm, { recursive: true, force: true });
  }
});

test("checkPacked reports a missing binary, a wrong mode or machine, a missing license file and digests that disagree", () => {
  const out = mkdtempSync(join(tmpdir(), "native-out-"));
  try {
    const x64 = tarball(out, packageName("linux-x64"), "1.2.3", { "THIRD_PARTY_LICENSES.txt": ["licenses\n"] });
    const arm = tarball(out, packageName("linux-arm64"), "1.2.3", { "bin/turno-input": [elf("linux-x64"), 0o644] });
    const browser = browserTarball(out, "1.2.3", {
      "linux-arm64": { version: "1.2.3", sha256: sha256("other bytes") },
    });
    assert.deepEqual(checkPacked(out, [x64, arm, browser], { published: nothingOnNpm }), [
      `${x64.tarball} has no bin/turno-input`,
      `${arm.tarball}: bin/turno-input has mode 644, not 755`,
      `${arm.tarball}: bin/turno-input is built for ELF machine 62, not 183 (linux-arm64)`,
      `${arm.tarball} has no THIRD_PARTY_LICENSES.txt`,
      `${arm.tarball} has no turno-native.node`,
      `${packageName("linux-x64")}@1.2.3 is neither in the plan nor on npm with its binary`,
      `${browser.tarball} records linux-arm64 as 1.2.3 ${sha256("other bytes")}, the plan packs 1.2.3 ${sha256(elf("linux-x64"))}`,
    ]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("checkPacked refuses a native package that lists the addon without shipping it", () => {
  const out = mkdtempSync(join(tmpdir(), "native-out-"));
  try {
    // The addon left out by hand: the helper's default would put one in.
    const noAddon = tarball(out, packageName("linux-x64"), "1.2.3", {
      "bin/turno-input": [elf("linux-x64"), 0o755],
      "THIRD_PARTY_LICENSES.txt": ["licenses\n"],
    });
    const other = nativeTarball(out, "linux-arm64", "1.2.3");
    const browser = browserTarball(out, "1.2.3", {
      "linux-x64": record("linux-x64"),
      "linux-arm64": record("linux-arm64"),
    });
    const problems = checkPacked(out, [noAddon, other, browser], { published: nothingOnNpm });
    assert.deepEqual(problems, [`${noAddon.tarball} has no turno-native.node`]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("checkPacked reports a turno-browser without native.json, a record of a package it does not depend on, and natives alone", () => {
  const out = mkdtempSync(join(tmpdir(), "native-out-"));
  try {
    const bare = browserTarball(out, "1.2.3", undefined);
    assert.deepEqual(checkPacked(out, [bare], { published: nothingOnNpm }), [
      `${bare.tarball} has no dist/native.json`,
    ]);
    const stray = browserTarball(out, "1.2.4", { "linux-x64": record("linux-x64", "1.2.4") }, false);
    assert.deepEqual(checkPacked(out, [stray], { published: nothingOnNpm }), [
      `${stray.tarball} records linux-x64, a package it does not depend on`,
    ]);
    const native = nativeTarball(out, "linux-x64", "1.2.4");
    assert.deepEqual(checkPacked(out, [native], { published: nothingOnNpm }), [
      "the plan has native packages without turno-browser, which records their digests",
    ]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
