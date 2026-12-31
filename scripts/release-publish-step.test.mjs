import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

// The publish job runs only in a release, with the npm token. These tests run its "Publish the
// tarballs" block itself, read from release.yml, as a step runs it (`bash -e`, a run step's shell
// when it sets no `shell:`, so no pipefail, in the step's working directory), with a stand-in npm
// on PATH and a stand-in macOS smoke check. So the lines CI runs are the release's own lines, with
// no copy to drift.
const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const STEP = "Publish the tarballs (dependencies first)";
const PUBLISH = 'npm publish "./$tarball" --provenance --access public --tag "$tag"';

function publishStep() {
  const workflow = parse(readFileSync(join(root, ".github/workflows/release.yml"), "utf8"), { merge: true });
  const steps = workflow.jobs.publish.steps.filter((s) => s.name === STEP);
  assert.equal(steps.length, 1, `release.yml: the publish job has one step "${STEP}"`);
  return steps[0];
}

// The stand-in npm: `view <name>@<version> version` answers from NPM_VIEW (a JSON map from
// name@version to "found", "missing", "down", "unauthorized", "forbidden" or { print }), and `publish ./<tarball>` from
// NPM_PUBLISH (a JSON map from tarball to { exit, err }; absent, it succeeds). Every call, and
// every macOS smoke check, goes to the calls file in order.
const NPM = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const [command, spec] = process.argv.slice(2);
appendFileSync(process.env.CALLS, \`npm \${process.argv.slice(2).join(" ")}\\n\`);
if (command === "publish") {
  const answer = JSON.parse(process.env.NPM_PUBLISH)[spec.replace(/^\\.\\//, "")] ?? { exit: 0, err: "" };
  process.stderr.write(answer.err);
  process.exit(answer.exit);
}
const answer = JSON.parse(process.env.NPM_VIEW)[spec];
if (answer === "found") console.log(spec.slice(spec.lastIndexOf("@") + 1));
else if (answer === "missing") {
  console.error("npm error code E404");
  console.error(\`npm error 404 No match found for version \${spec}\`);
  process.exit(1);
} else if (answer === "down") {
  console.error("npm error code ETIMEDOUT");
  process.exit(1);
} else if (answer === "unauthorized") {
  console.error("npm error code E401");
  console.error("npm error 401 Unauthorized - GET https://registry.npmjs.org/turno-core - authentication token not valid");
  process.exit(1);
} else if (answer === "forbidden") {
  console.error("npm error code E403");
  console.error("npm error 403 403 Forbidden - GET https://registry.npmjs.org/turno-core - Forbidden");
  process.exit(1);
} else if (answer?.print !== undefined) console.log(answer.print);
else process.exit(99);
`;

const PLAN = [
  { name: "turno-core", version: "1.2.3", tag: "latest", tarball: "turno-core-1.2.3.tgz" },
  { name: "turno-browser", version: "4.5.6", tag: "latest", tarball: "turno-browser-4.5.6.tgz" },
];

/** Runs the step on PLAN with npm answering `view`; returns its status, output, calls and summary. */
function runStep(view, publishes = {}) {
  const step = publishStep();
  const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
  try {
    const bin = join(dir, "bin");
    const temp = join(dir, "runner-temp");
    const work = join(dir, step["working-directory"]);
    for (const path of [bin, temp, work]) mkdirSync(path, { recursive: true });
    writeFileSync(join(bin, "npm"), NPM);
    chmodSync(join(bin, "npm"), 0o755);
    const calls = join(dir, "calls");
    writeFileSync(calls, "");
    writeFileSync(join(temp, "macos-smoke.sh"), 'macos_smoke_check() { echo macos_smoke_check >> "$CALLS"; }\n');
    writeFileSync(join(work, "plan.json"), JSON.stringify(PLAN));
    const summary = join(dir, "summary.md");
    writeFileSync(summary, "");
    const script = join(dir, "step.sh");
    writeFileSync(script, step.run);
    const result = spawnSync("bash", ["-e", script], {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        RUNNER_TEMP: temp,
        GITHUB_STEP_SUMMARY: summary,
        CALLS: calls,
        NPM_VIEW: JSON.stringify(view),
        NPM_PUBLISH: JSON.stringify(publishes),
      },
    });
    return {
      status: result.status,
      out: result.stdout,
      err: result.stderr,
      calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
      summary: readFileSync(summary, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const view = (spec) => `npm view ${spec} version`;
const publish = (tarball) => `npm publish ./${tarball} --provenance --access public --tag latest`;

test("the step keeps its place, its flags and the macOS check right before each npm publish", () => {
  const step = publishStep();
  const how = (s) => ({
    "working-directory": s["working-directory"],
    env: s.env,
    if: s.if,
    shell: s.shell,
    "continue-on-error": s["continue-on-error"],
    uses: s.uses,
  });
  assert.deepEqual(how(step), {
    "working-directory": "release",
    env: { GH_TOKEN: "${{ github.token }}" },
    if: undefined,
    shell: undefined,
    "continue-on-error": undefined,
    uses: undefined,
  });
  const lines = step.run.split("\n").map((line) => line.trim());
  const publishing = lines.filter((line) => line.includes('npm publish "'));
  assert.equal(publishing.length, 1);
  // Its own status decides: no pipe, which `bash -e` without pipefail would let pass a failure.
  assert.ok(
    publishing[0].startsWith(`${PUBLISH} >"$RUNNER_TEMP/npm-publish.log" 2>&1 || publish=$?`),
    `the step runs exactly: ${PUBLISH}`,
  );
  const at = lines.indexOf(publishing[0]);
  assert.deepEqual(lines.slice(at - 2, at), ["macos_smoke_check", "publish=0"]);
});

test("(a) every version already on npm: nothing is published, and each skip is a warning", () => {
  const run = runStep({ "turno-core@1.2.3": "found", "turno-browser@4.5.6": "found" });
  assert.equal(run.status, 0, run.err);
  assert.deepEqual(run.calls, [view("turno-core@1.2.3"), view("turno-browser@4.5.6")]);
  for (const spec of ["turno-core@1.2.3", "turno-browser@4.5.6"])
    assert.match(run.out, new RegExp(`::warning::${spec} is already on npm: skipped`));
  assert.match(run.summary, /Published: none\. Already on npm, skipped: turno-core@1\.2\.3 turno-browser@4\.5\.6\./);
});

test("(b) no version on npm (E404): each is published in plan order, the macOS check first", () => {
  const run = runStep({ "turno-core@1.2.3": "missing", "turno-browser@4.5.6": "missing" });
  assert.equal(run.status, 0, run.err);
  assert.deepEqual(run.calls, [
    view("turno-core@1.2.3"),
    "macos_smoke_check",
    publish("turno-core-1.2.3.tgz"),
    view("turno-browser@4.5.6"),
    "macos_smoke_check",
    publish("turno-browser-4.5.6.tgz"),
  ]);
  assert.doesNotMatch(run.out, /::warning::/);
  assert.match(run.summary, /Published: turno-core@1\.2\.3 turno-browser@4\.5\.6\. Already on npm, skipped: none\./);
});

test("(c) a partial publish: only the missing version goes out, and the log names both", () => {
  const run = runStep({ "turno-core@1.2.3": "found", "turno-browser@4.5.6": "missing" });
  assert.equal(run.status, 0, run.err);
  assert.deepEqual(run.calls, [
    view("turno-core@1.2.3"),
    view("turno-browser@4.5.6"),
    "macos_smoke_check",
    publish("turno-browser-4.5.6.tgz"),
  ]);
  assert.match(run.out, /::warning::turno-core@1\.2\.3 is already on npm: skipped/);
  assert.match(run.out, /turno-browser@4\.5\.6 is not on npm \(E404\): publishing turno-browser-4\.5\.6\.tgz/);
  assert.match(run.summary, /Published: turno-browser@4\.5\.6\. Already on npm, skipped: turno-core@1\.2\.3\./);
});

test("(d) npm view fails without E404: the step fails there and publishes nothing more", () => {
  const run = runStep({ "turno-core@1.2.3": "missing", "turno-browser@4.5.6": "down" });
  assert.notEqual(run.status, 0);
  assert.deepEqual(run.calls, [
    view("turno-core@1.2.3"),
    "macos_smoke_check",
    publish("turno-core-1.2.3.tgz"),
    view("turno-browser@4.5.6"),
  ]);
  assert.match(run.err, /ETIMEDOUT/);
  assert.match(run.err, /::error::npm view turno-browser@4\.5\.6 failed with no E404/);
  // What went out before the failure is still in the summary.
  assert.match(run.summary, /^Published: turno-core@1\.2\.3\. Already on npm, skipped: none\.$/m);
  assert.match(run.out, /Published: turno-core@1\.2\.3\. Already on npm, skipped: none\./);
});

test("(d) npm view refused (E401, E403): the step fails, and nothing is published", () => {
  for (const [answer, code] of [
    ["unauthorized", "E401"],
    ["forbidden", "E403"],
  ]) {
    const run = runStep({ "turno-core@1.2.3": "found", "turno-browser@4.5.6": answer });
    assert.notEqual(run.status, 0, code);
    assert.deepEqual(run.calls, [view("turno-core@1.2.3"), view("turno-browser@4.5.6")]);
    assert.match(run.err, new RegExp(`code ${code}`));
    assert.match(run.err, /::error::npm view turno-browser@4\.5\.6 failed with no E404/);
    assert.match(run.summary, /^Published: none\. Already on npm, skipped: turno-core@1\.2\.3\.$/m);
  }
});

test("(d) npm view answers something other than the version: the step fails, nothing is published", () => {
  for (const print of ["", "4.5.7"]) {
    const run = runStep({ "turno-core@1.2.3": { print }, "turno-browser@4.5.6": "missing" });
    assert.notEqual(run.status, 0, `npm view printed '${print}'`);
    assert.deepEqual(run.calls, [view("turno-core@1.2.3")]);
    assert.match(run.err, /::error::npm view turno-core@1\.2\.3 answered/);
    assert.match(run.summary, /^Published: none\. Already on npm, skipped: none\.$/m);
  }
});

const missing = { "turno-core@1.2.3": "missing", "turno-browser@4.5.6": "missing" };
const bothPublished = [
  view("turno-core@1.2.3"),
  "macos_smoke_check",
  publish("turno-core-1.2.3.tgz"),
  view("turno-browser@4.5.6"),
  "macos_smoke_check",
  publish("turno-browser-4.5.6.tgz"),
];
// What npm prints when the registry refuses a version it has (npm-registry-fetch's HttpErrorGeneral
// with the registry's text), and when npm's own check before the upload finds it.
const registryRefusal = (
  name,
  version,
  text = `You cannot publish over the previously published versions: ${version}.`,
) => `npm error code E403\nnpm error 403 403 Forbidden - PUT https://registry.npmjs.org/${name} - ${text}\n`;
const ownRefusal = (version) => `npm error You cannot publish over the previously published versions: ${version}.\n`;

test("a failed npm publish still stops the step at that package", () => {
  const run = runStep(missing, { "turno-core-1.2.3.tgz": { exit: 1, err: "npm error code E500\n" } });
  assert.notEqual(run.status, 0);
  assert.deepEqual(run.calls, [view("turno-core@1.2.3"), "macos_smoke_check", publish("turno-core-1.2.3.tgz")]);
  assert.match(run.out, /npm error code E500/);
  assert.match(run.err, /::error::npm publish turno-core@1\.2\.3 failed \(exit 1\): stopping/);
  assert.match(run.summary, /^Published: none\. Already on npm, skipped: none\.$/m);
});

test("npm view still says E404 but npm publish refuses the version as already published: skipped", () => {
  for (const err of [
    registryRefusal("turno-core", "1.2.3"),
    registryRefusal("turno-core", "1.2.3", "you Cannot Publish over the previously published version: 1.2.3."),
    ownRefusal("1.2.3"),
  ]) {
    const run = runStep(missing, { "turno-core-1.2.3.tgz": { exit: 1, err } });
    assert.equal(run.status, 0, `${err}\n${run.err}`);
    assert.deepEqual(run.calls, bothPublished);
    assert.match(run.out, /::warning::turno-core@1\.2\.3 is already on npm \(npm view did not show it yet\): skipped/);
    assert.match(run.summary, /Published: turno-browser@4\.5\.6\. Already on npm, skipped: turno-core@1\.2\.3\./);
  }
});

test("any other refusal of npm publish fails the step, an E403 included", () => {
  for (const err of [
    registryRefusal(
      "turno-core",
      "1.2.3",
      'You do not have permission to publish "turno-core". Are you logged in as the correct user?',
    ),
    // The already-published text under another code is not the registry's refusal.
    `npm error code E409\nnpm error You cannot publish over the previously published versions: 1.2.3.\n`,
  ]) {
    const run = runStep(missing, { "turno-core-1.2.3.tgz": { exit: 1, err } });
    assert.notEqual(run.status, 0, err);
    assert.deepEqual(run.calls, [view("turno-core@1.2.3"), "macos_smoke_check", publish("turno-core-1.2.3.tgz")]);
    assert.match(run.err, /::error::npm publish turno-core@1\.2\.3 failed \(exit 1\): stopping/);
    assert.match(run.summary, /^Published: none\. Already on npm, skipped: none\.$/m);
  }
});

test("a partial publish: one tarball refused as already published, the next published, both named", () => {
  const run = runStep(missing, {
    "turno-core-1.2.3.tgz": { exit: 1, err: registryRefusal("turno-core", "1.2.3") },
  });
  assert.equal(run.status, 0, run.err);
  assert.deepEqual(run.calls, bothPublished);
  assert.match(run.out, /You cannot publish over the previously published versions: 1\.2\.3\./);
  assert.match(run.summary, /Published: turno-browser@4\.5\.6\. Already on npm, skipped: turno-core@1\.2\.3\./);
});
