import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
  }
  return { base, builds };
}

/**
 * One build folder per target, laid out as the native job uploads it and the build job downloads
 * it: the binary, the licenses, the commit, and the addon with the digest the job took of it.
 */
function build(builds, target, bytes, addon = elf(target, " addon", 3)) {
  const dir = join(builds, `turno-input-${target}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "turno-input"), bytes);
  writeFileSync(join(dir, "turno-input.sha256"), `${sha256(bytes)}  turno-input\n`);
  writeFileSync(join(dir, "THIRD_PARTY_LICENSES.txt"), "licenses\n");
  if (addon) {
    writeFileSync(join(dir, "turno-native.node"), addon);
    writeFileSync(join(dir, "turno-native.node.sha256"), `${sha256(addon)}  turno-native.node\n`);
  }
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
    // The binary back to its own bytes, so what fails next is only the addon.
    build(builds, "linux-arm64", elf("linux-arm64"));
    // The addon's own digest from the building job: bytes that came back changed fail here.
    const addon = join(builds, "turno-input-linux-arm64", "turno-native.node");
    writeFileSync(addon, elf("linux-arm64", " addon changed"));
    assert.throws(
      () => quiet(() => stage(builds, base, { published: nothingOnNpm })),
      /linux-arm64: turno-native.node does not have the digest its build recorded/,
    );
    // The addon gone, then its digest gone, are refusals of their own.
    rmSync(addon);
    assert.throws(
      () => quiet(() => stage(builds, base, { published: nothingOnNpm })),
      /linux-arm64: no turno-native.node in/,
    );
    build(builds, "linux-arm64", elf("linux-arm64"));
    rmSync(join(builds, "turno-input-linux-arm64", "turno-native.node.sha256"));
    assert.throws(
      () => quiet(() => stage(builds, base, { published: nothingOnNpm })),
      /linux-arm64: no turno-native.node.sha256 in/,
    );
    rmSync(join(builds, "turno-input-linux-arm64"), { recursive: true });
    assert.throws(() => quiet(() => stage(builds, base, { published: nothingOnNpm })), /linux-arm64: no build in/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("stage of one target (the install smoke's) stages that build alone, and the manifest records it alone", () => {
  const { base, builds } = fixture();
  try {
    rmSync(join(builds, "turno-input-linux-arm64"), { recursive: true });
    quiet(() => stage(builds, base, { published: nothingOnNpm, targets: ["linux-x64"] }));
    assert.deepEqual(manifestFor(base), {
      "turno-input": { "linux-x64": record("linux-x64") },
      "turno-native": { "linux-x64": record("linux-x64", "1.2.3", elf("linux-x64", " addon", 3)) },
    });
    assert.throws(
      () => quiet(() => stage(builds, base, { published: nothingOnNpm, targets: ["darwin-arm64"] })),
      /darwin-arm64 is not a native target/,
    );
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

test("checkPacked catches an addon record that drifted from the packed addon", () => {
  const out = mkdtempSync(join(tmpdir(), "native-out-"));
  try {
    const x64 = nativeTarball(out, "linux-x64");
    const arm = nativeTarball(out, "linux-arm64");
    const plan = [x64, arm];
    const good = browserTarball(out, "1.2.3", {
      "linux-x64": { version: "1.2.3", sha256: sha256(elf("linux-x64")) },
      "linux-arm64": { version: "1.2.3", sha256: sha256(elf("linux-arm64")) },
    });
    assert.deepEqual(checkPacked(out, [...plan, good], { published: nothingOnNpm }), []);
    // The record naming other addon bytes, and one that leaves the addon out entirely.
    const changed = elf("linux-arm64", " addon", 4);
    const wrong = tarball(out, "turno-browser", "1.2.3", {
      "package.json": [
        JSON.stringify({
          name: "turno-browser",
          version: "1.2.3",
          optionalDependencies: Object.fromEntries(TARGETS.map((t) => [packageName(t), "1.2.3"])),
        }),
      ],
      "dist/native.json": [
        JSON.stringify({
          "turno-input": {
            "linux-x64": { version: "1.2.3", sha256: sha256(elf("linux-x64")) },
            "linux-arm64": { version: "1.2.3", sha256: sha256(elf("linux-arm64")) },
          },
          "turno-native": {
            "linux-x64": { version: "1.2.3", sha256: sha256(elf("linux-x64", " addon", 3)) },
            "linux-arm64": { version: "1.2.3", sha256: sha256(changed) },
          },
        }),
      ],
    });
    assert.deepEqual(checkPacked(out, [...plan, wrong], { published: nothingOnNpm }), [
      `turno-browser-1.2.3.tgz records turno-native.node for linux-arm64 as 1.2.3 ${sha256(changed)}, the plan packs 1.2.3 ${sha256(elf("linux-arm64", " addon", 3))}`,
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

/**
 * The command itself, as the workflows call it, against an empty build folder and an `npm` on PATH
 * that records what it was asked and answers "not published": it stops at the first target with
 * no build, before writing anything into the packages.
 */
function stageCommand(...args) {
  const dir = mkdtempSync(join(tmpdir(), "native-dist-cli-"));
  const calls = join(dir, "npm-calls");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "npm"), `#!/bin/sh\necho "$*" >> "${calls}"\nexit 1\n`);
  chmodSync(join(dir, "bin", "npm"), 0o755);
  mkdirSync(join(dir, "builds"));
  const script = fileURLToPath(new URL("./native-dist.mjs", import.meta.url));
  try {
    execFileSync(process.execPath, [script, "stage", join(dir, "builds"), ...args], {
      env: { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` },
      stdio: "pipe",
    });
    return { status: 0, stderr: "", npm: [] };
  } catch (err) {
    let npm = [];
    try {
      npm = readFileSync(calls, "utf8").trim().split("\n");
    } catch {}
    return { status: err.status, stderr: err.stderr.toString().replaceAll(join(dir, "builds"), "<builds>"), npm };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the release's exact call, stage <folder>: every target, npm asked first, then the build", () => {
  const { version } = JSON.parse(readFileSync(join(packageDir(TARGETS[0]), "package.json"), "utf8"));
  const got = stageCommand();
  assert.equal(got.status, 1);
  assert.equal(got.stderr.trim(), `native-dist: ${TARGETS[0]}: no build in <builds>/turno-input-${TARGETS[0]}`);
  assert.deepEqual(got.npm, [`view ${packageName(TARGETS[0])}@${version} version`]);
});

test("the install smoke's call stages its one target from the build, without asking npm", () => {
  const got = stageCommand("--target", "linux-arm64", "--from-build");
  assert.equal(got.stderr.trim(), "native-dist: linux-arm64: no build in <builds>/turno-input-linux-arm64");
  assert.deepEqual(got.npm, []);
  for (const [args, message] of [
    [["--target", "linux-x64", "--target", "linux-arm64"], "--target given more than once"],
    [["--target"], "--target needs a target"],
    [["--target", "darwin-arm64"], "darwin-arm64 is not a native target (linux-x64, linux-arm64)"],
    [["--from-bild"], "unknown arguments: --from-bild"],
  ]) {
    const refused = stageCommand(...args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.equal(refused.stderr.trim(), `native-dist: ${message}`);
    assert.deepEqual(refused.npm, [], "refused before asking npm");
  }
});
