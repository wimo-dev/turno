import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

// The release's native job builds, loads and collects the captcha addon on each target, and a
// command there that CI never ran reaches a release untried. CI's native jobs, one per target's
// runner, run the same commands; these tests keep the copies in step and run the load as a step
// runs it.
const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const ADDON = "node_modules/.cache/turno-native/turno-native.node";
const RELEASE = ".github/workflows/release.yml";
const CI = ".github/workflows/ci.yml";
// The CI jobs that run the release's addon steps: the native core's, where the x64 runner runs,
// and the arm64 lane, on the runner the release builds arm64 on.
const LANES = ["native", "native-arm"];

function step(file, job, name) {
  const workflow = parse(readFileSync(join(root, file), "utf8"));
  const found = workflow.jobs[job].steps.find((s) => s.name === name);
  assert.ok(found, `${file}: the ${job} job has no step "${name}"`);
  return found;
}

/** The lines a run block executes: comments and blank lines left out, indentation trimmed. */
const commands = (run) =>
  run
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

for (const lane of LANES) {
  test(`CI's ${lane} job runs the release's addon build, load and floor, line for line`, () => {
    const release = step(RELEASE, "native", "Build the captcha addon");
    const ci = step(CI, lane, "Build the captcha addon");
    assert.deepEqual(commands(ci.run), commands(release.run));
    // Where and how the lines run, and when: a working-directory on one copy alone would move the
    // relative paths in that copy only. The release's scope gate reads an output CI does not have,
    // so it is the one condition the copies may differ by, and it is pinned here.
    const SCOPE = "steps.scope.outputs.build == 'true'";
    assert.equal(release.if, SCOPE);
    const how = (s) => ({ "working-directory": s["working-directory"], shell: s.shell, if: s.if });
    assert.deepEqual(how(ci), { ...how(release), if: undefined });
    for (const line of ["node scripts/native-build.mjs", `node scripts/glibc-floor.mjs ${ADDON}`])
      assert.ok(commands(release.run).includes(line), line);
  });

  test(`CI's ${lane} job collects the addon with the release's own lines`, () => {
    const ours = (run) =>
      commands(run).filter((line) => line.includes("turno-native.node") && !line.startsWith("cat "));
    const release = step(RELEASE, "native", "Collect");
    const lines = ours(release.run);
    assert.equal(lines.length, 2, "the release copies the addon and records its digest");
    const ci = step(CI, lane, "Collect the captcha addon as the release does");
    for (const line of lines) assert.ok(commands(ci.run).includes(line), line);
    // A shell, working-directory or condition on one copy alone would run the lines elsewhere,
    // or not at all: the step carries neither, as the release's has neither beyond its gate.
    const how = (s) => ({ "working-directory": s["working-directory"], shell: s.shell, if: s.if });
    assert.equal(release.if, "steps.scope.outputs.build == 'true'");
    assert.deepEqual(how(ci), { ...how(release), if: undefined });
  });
}

// The install smoke packs turno-browser with the turno-input and addon of the leg's machine, built
// and collected by the release's own steps, so what it installs is what a release would ship. Its
// copies run on the Linux legs only; the rest of each step is the release's.
const INSTALL = ".github/workflows/install.yml";
const LINUX = "runner.os == 'Linux'";
const RELEASE_GATE = "steps.scope.outputs.build == 'true'";
// Every field a step can carry that changes how or whether it runs: a copy may differ from the
// release's only by its condition, and both carry exactly the same keys.
const shape = (s) => ({
  "working-directory": s["working-directory"],
  shell: s.shell,
  env: s.env,
  "continue-on-error": s["continue-on-error"],
  "timeout-minutes": s["timeout-minutes"],
});
const keys = (s) => Object.keys(s).sort();

for (const name of ["Rust toolchain", "Build", "Build the captcha addon", "Crate licenses"]) {
  test(`${INSTALL}: "${name}" is the release native job's, line for line`, () => {
    const release = step(RELEASE, "native", name);
    const install = step(INSTALL, "install", name);
    assert.deepEqual(commands(install.run), commands(release.run));
    assert.deepEqual(shape(install), shape(release));
    assert.deepEqual(keys(install), keys(release));
    assert.equal(release.if, RELEASE_GATE);
    assert.equal(install.if, LINUX);
  });
}

// The release's Collect also stamps the commit (the build job checks it, from SHA) and writes the
// run summary. The stage reads neither, so those are the only lines and env the copy leaves out.
const RELEASE_ONLY = {
  commit: 'echo "$SHA" > "$out/commit"',
  summary: [
    "{",
    'echo "### turno-input $TARGET"',
    "echo '```'",
    'cat "$out/turno-input.sha256" "$out/turno-native.node.sha256"',
    "echo '```'",
    '} >> "$GITHUB_STEP_SUMMARY"',
  ],
  env: "SHA",
};

test(`${INSTALL}: "Collect" is the release's, less its commit stamp, summary and SHA`, () => {
  const release = step(RELEASE, "native", "Collect");
  const install = step(INSTALL, "install", "Collect");
  const lines = commands(release.run);
  const commit = lines.indexOf(RELEASE_ONLY.commit);
  assert.notEqual(commit, -1, "the release stamps the commit");
  lines.splice(commit, 1);
  const from = lines.indexOf("{");
  assert.deepEqual(lines.splice(from, RELEASE_ONLY.summary.length), RELEASE_ONLY.summary);
  assert.deepEqual(commands(install.run), lines);
  assert.ok(
    lines.some((line) => line.includes("turno-native.node")),
    "the copy collects the addon",
  );
  assert.ok(
    lines.some((line) => line.includes("release/turno-input")),
    "the copy collects turno-input",
  );
  const { [RELEASE_ONLY.env]: sha, ...env } = release.env;
  assert.ok(sha, "the release's Collect reads SHA");
  assert.deepEqual(shape(install), { ...shape(release), env });
  assert.deepEqual(keys(install), keys(release));
  assert.equal(release.if, RELEASE_GATE);
  assert.equal(install.if, LINUX);
});

test(`${INSTALL}: each Linux leg builds its target on the release's runner, and stages it before packing`, () => {
  const workflow = parse(readFileSync(join(root, INSTALL), "utf8"));
  const release = parse(readFileSync(join(root, RELEASE), "utf8")).jobs.native.strategy.matrix.include;
  const legs = workflow.jobs.install.strategy.matrix.include.filter((leg) => leg.target);
  assert.deepEqual(
    legs.map(({ os, target, triple }) => ({ os, target, triple })),
    release.map(({ runner, target, triple }) => ({ os: runner, target, triple })),
  );
  const names = workflow.jobs.install.steps.map((s) => s.name ?? s.run ?? s.uses);
  const stage = names.indexOf("Stage turno-input and the captcha addon into the native package");
  const pack = names.indexOf("Pack the packages as a release would (prepack builds and writes the shrinkwrap)");
  assert.ok(stage > names.indexOf("Collect") && stage < pack, "stage after collect and before pack");
  const { run } = workflow.jobs.install.steps[stage];
  assert.equal(run, 'node scripts/native-dist.mjs stage "$RUNNER_TEMP" --target "$TARGET" --from-build');
});

for (const [file, lane] of [[RELEASE, "native"], ...LANES.map((lane) => [CI, lane]), [INSTALL, "install"]]) {
  test(`${file}: ${lane} finds the addon by the relative path the load check is given`, () => {
    const { run } = step(file, lane, "Build the captcha addon");
    const match = run.match(/node -e '\n([\s\S]*?)\n\s*' "([^"]+)"/);
    assert.ok(match, `${file} has no addon load check`);
    const [, code, path] = match;
    assert.equal(path, ADDON);
    const dir = mkdtempSync(join(tmpdir(), "native-load-"));
    try {
      // A CommonJS stand-in for the addon: require() picks the loader by extension, so it is a .js
      // file under the same relative directories, run from where a step runs.
      mkdirSync(join(dir, "node_modules/.cache/turno-native"), { recursive: true });
      const standIn = "node_modules/.cache/turno-native/turno-native.js";
      writeFileSync(join(dir, standIn), "exports.planMove = () => null;\n");
      execFileSync(process.execPath, ["-e", code, standIn], { cwd: dir, stdio: "pipe" });
      writeFileSync(join(dir, standIn), "exports.other = 1;\n");
      assert.throws(
        () => execFileSync(process.execPath, ["-e", code, standIn], { cwd: dir, stdio: "pipe" }),
        /the addon loaded without its planners/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
