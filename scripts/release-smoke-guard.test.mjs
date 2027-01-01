import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { checkLateSmoke, checkSmoke } from "./release-smoke-guard.mjs";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const late = readFileSync(new URL("../.github/workflows/release-smoke-macos.yml", import.meta.url), "utf8");

test("release smoke jobs have no secrets, write permissions or id-token", () => {
  assert.doesNotThrow(() => checkSmoke(workflow));
  for (const addition of [
    "    env:\n      TOKEN: ${{ secrets.TOKEN }}\n",
    "    env:\n      TOKEN: ${{ secrets['NPM_TOKEN'] }}\n",
    '    env:\n      TOKEN: ${{ secrets["X"] }}\n',
    "    env:\n      TOKEN: ${{ toJSON(secrets) }}\n",
    "    env:\n      TOKEN: ${{ format('{0}', secrets) }}\n",
    "    env:\n      TOKEN: ${{ join(secrets, ',') }}\n",
    "    env:\n      TOKEN: ${{ format('}}{0}', toJSON(secrets)) }}\n",
    "    secrets: inherit\n",
    "    permissions: write-all\n",
    "    permissions:\n      contents: write\n",
    "    permissions:\n      id-token: read\n",
  ]) {
    for (const job of ["smoke", "smoke-macos"]) {
      const changed = workflow.replace(`  ${job}:\n`, `  ${job}:\n${addition}`);
      assert.throws(() => checkSmoke(changed), undefined, `${job}: ${addition}`);
    }
  }
  assert.throws(() => checkSmoke(workflow.replace("  smoke:\n", "  renamed:\n")));
  const third =
    "  extra-smoke:\n    permissions: write-all\n    env:\n      TOKEN: ${{ secrets.TOKEN }}\n    steps: *smoke-steps\n\n";
  assert.throws(() => checkSmoke(workflow.replace("  publish:\n", `${third}  publish:\n`)));
  const safeThird = "  extra-smoke:\n    permissions:\n      contents: read\n    steps: *smoke-steps\n\n";
  assert.throws(() => checkSmoke(workflow.replace("  publish:\n", `${safeThird}  publish:\n`)));
});

test("zizmor ignores the global install from its step's run header, and nothing else", () => {
  // A comment inside a run block is shell, which zizmor does not read; the step's `run:` header
  // is a YAML comment it honours, and it moves with the step instead of with a line number.
  assert.equal(
    [...workflow.matchAll(/zizmor: ignore\[adhoc-packages\]/g)].length,
    1,
    "exactly one step carries the ignore",
  );
  const lines = workflow.split("\n");
  const ignore = lines.findIndex((line) => line.includes("zizmor: ignore[adhoc-packages]"));
  assert.match(lines[ignore], /^\s+run: \| # zizmor: ignore\[adhoc-packages\]$/);
  // The step it opens is the smoke's install, and the block holds one installer and no other.
  const name = lines
    .slice(0, ignore)
    .reverse()
    .find((line) => line.trimStart().startsWith("- name: "));
  assert.equal(name?.trim(), "- name: Install the tarballs with npm into a clean prefix");
  const next = lines.findIndex((line, at) => at > ignore && line.startsWith("      - "));
  const body = lines.slice(ignore, next === -1 ? undefined : next).join("\n");
  assert.equal([...body.matchAll(/npm install --global/g)].length, 1);
  for (const other of [/\bnpx\b/, /\bpnpm (add|dlx|install)\b/, /\bpip[0-9]? install\b/, /curl[^|]*\| *sh\b/])
    assert.doesNotMatch(body, other);
  // No line is pinned in the config: the header carries the ignore, wherever the step lands.
  const config = readFileSync(new URL("../.github/zizmor.yml", import.meta.url), "utf8");
  assert.doesNotMatch(config, /^\s*-\s*\S/m);
});

/** The same text, unless a replacement changed nothing: then the test itself fails. */
function changed(text, before, after) {
  const out = text.replace(before, after);
  assert.notEqual(out, text, `the replacement of ${JSON.stringify(before.slice(0, 60))} matched nothing`);
  return out;
}

test("release smoke guard checks resolved aliases and inherited secrets", () => {
  for (const anchor of ["_i", "1", "é"]) {
    const text = changed(
      workflow,
      "        run: | # zizmor: ignore[adhoc-packages]\n          node scripts/local-registry.mjs",
      `        run: &${anchor} | # zizmor: ignore[adhoc-packages]\n          node scripts/local-registry.mjs`,
    );
    const aliased = changed(
      text,
      "  publish:\n",
      `  extra:\n    runs-on: ubuntu-latest\n    steps: [{run: *${anchor}}]\n\n  publish:\n`,
    );
    assert.throws(() => checkSmoke(aliased), /Review the zizmor ignore/, anchor);
  }
  const flow = changed(
    workflow,
    "  publish:\n",
    '  extra: {"runs-on":"ubuntu-latest", "steps":*smoke-steps}\n\n  publish:\n',
  );
  assert.throws(() => checkSmoke(flow), /Review the zizmor ignore/);
  const moved = changed(
    changed(workflow, "      - &verify-release\n", "      -\n"),
    "      - name: Install the tarballs with npm into a clean prefix",
    "      - &verify-release\n        name: Install the tarballs with npm into a clean prefix",
  );
  assert.throws(() => checkSmoke(moved), /Review the zizmor ignore/);
  // A workflow env or defaults, with secrets or without, is refused outright.
  for (const [inherited, key] of [
    ["env:\n  TOKEN: ${{ secrets.NPM_TOKEN }}\n\n", "env"],
    ["defaults:\n  run:\n    working-directory: ${{ secrets.PATH }}\n\n", "defaults"],
  ])
    assert.throws(
      () => checkSmoke(changed(workflow, "\njobs:\n", `\n${inherited}jobs:\n`)),
      new RegExp(`release.yml may not set ${key}`),
    );
});

test("smoke steps and steps that start the local registry keep the conditions they have, on their own step", () => {
  const harden = "        if: runner.os == 'Linux'\n";
  const native = "        if: runner.os == 'Linux' && runner.arch == 'X64'\n";
  const critical = "      - name: Navigate, snapshot, read, type, click and log in\n";
  const install = "      - name: Install the tarballs with npm into a clean prefix\n";
  const lenientLine = "        continue-on-error: ${{ runner.os == 'macOS' }}\n";
  for (const anchor of [harden, native, critical, install, lenientLine])
    assert.equal(workflow.split(anchor).length, 2, anchor);
  const refused = /may only carry (no if:|if: runner)/;
  const conditions = [
    "${{ secrets.TOKEN != '' }}",
    "github.event_name == 'push'",
    "vars.SMOKE == 'off'",
    "${{ runner.os == 'Linux' }}",
    "runner.os == 'Linux' || true",
    "runner.os == 'macOS'",
    "runner.os == 'Linux' && runner.os == 'macOS'",
    "runner.arch == 'Nope'",
    "always()",
  ];
  for (const condition of conditions) {
    const quoted = JSON.stringify(condition);
    assert.throws(() => checkSmoke(workflow.replace(harden, `        if: ${quoted}\n`)), refused, condition);
    assert.throws(() => checkSmoke(workflow.replace(native, `        if: ${quoted}\n`)), refused, condition);
  }
  // A step with no condition today may not get one, even a Linux one: on the install or start step
  // it would leave smoke-macos with nothing that can fail, and its gate would read a pass.
  for (const condition of [...conditions, "runner.os == 'Linux'", "runner.os == 'Linux' && runner.arch == 'X64'"]) {
    const quoted = JSON.stringify(condition);
    for (const anchor of [critical, install])
      assert.throws(() => checkSmoke(workflow.replace(anchor, `${anchor}        if: ${quoted}\n`)), refused, condition);
  }
  // The two conditions do not move between steps.
  assert.throws(() => checkSmoke(workflow.replace(harden, native)), refused);
  assert.throws(() => checkSmoke(workflow.replace(native, harden)), refused);
  // Conditions that are not strings.
  for (const value of ["false", "0", "null", "~"])
    for (const anchor of [harden, native])
      assert.throws(() => checkSmoke(workflow.replace(anchor, `        if: ${value}\n`)), refused, value);
  // A step that starts the local registry, in another job, may carry no condition.
  const elsewhere =
    "  registry-elsewhere:\n    runs-on: ubuntu-latest\n    steps:\n      - if: runner.os == 'Linux'\n        run: node scripts/local-registry.mjs release\n\n";
  assert.throws(
    () => checkSmoke(workflow.replace("  publish:\n", `${elsewhere}  publish:\n`)),
    /registry-elsewhere step 1 may only carry no if:/,
  );
  // continue-on-error: only the critical step's, and only macOS's.
  const lenient = /may not continue on error/;
  for (const value of ["true", "${{ true }}", "${{ vars.X == 'y' }}", "${{ runner.os == 'Linux' }}"]) {
    assert.throws(
      () => checkSmoke(workflow.replace(lenientLine, `        continue-on-error: ${value}\n`)),
      lenient,
      value,
    );
    assert.throws(
      () => checkSmoke(workflow.replace(install, `${install}        continue-on-error: ${value}\n`)),
      lenient,
      value,
    );
  }
  assert.throws(() => checkSmoke(workflow.replace(install, `${install}${lenientLine}`)), lenient);
});

test("the jobs publish waits on, and publish, keep their exact shape", () => {
  const jobAt = (id) => {
    const at = workflow.indexOf(`\n  ${id}:\n`);
    assert.notEqual(at, -1, id);
    return at + 1;
  };
  // Adds `line` right under the job's key, or replaces the job's own line for `key`.
  const withKey = (id, key, value) => {
    const start = jobAt(id);
    const end = workflow.indexOf("\n    steps:", start);
    const head = workflow.slice(start, end);
    const own = new RegExp(`\n {4}${key}:[^\n]*(\n {6}[^\n]*)*`);
    const line = `\n    ${key}: ${value}`;
    const changed = own.test(head) ? head.replace(own, line) : head.replace(`${id}:`, `${id}:${line}`);
    return workflow.slice(0, start) + changed + workflow.slice(end);
  };
  assert.doesNotThrow(() => checkSmoke(workflow));
  for (const id of ["smoke", "smoke-macos", "smoke-macos-gate", "ci-gate", "publish"]) {
    for (const [key, value] of [
      ["continue-on-error", "true"],
      ["continue-on-error", "${{ runner.os == 'Linux' }}"],
      ["if", "always()"],
      ["if", "${{ !cancelled() }}"],
      ["if", "needs.build.outputs.count != '0' || always()"],
      ["runs-on", "ubuntu-24.04-arm"],
      ["runs-on", "[self-hosted, linux]"],
      ["needs", "[]"],
      ["strategy", "{matrix: {os: [ubuntu-latest]}}"],
      ["uses", "./.github/workflows/standalone.yml"],
      ["defaults", "{run: {shell: 'true {0}'}}"],
      ["container", "ubuntu:24.04"],
      ["services", "{db: {image: 'postgres'}}"],
      ["env", "{npm_config_dry_run: 'true'}"],
    ])
      assert.throws(
        () => checkSmoke(withKey(id, key, value)),
        new RegExp(`^Error: ${id} must have ${key}:`),
        `${id} ${key}: ${value}`,
      );
    assert.throws(() => checkSmoke(withKey(id, "needs", "[build, smoke]")), new RegExp(`${id} must have needs:`));
  }
  assert.throws(() => checkSmoke(withKey("publish", "needs", "[build, smoke, ci-gate]")), /publish must have needs:/);
  assert.throws(
    () => checkSmoke(workflow.replace("  ci-gate:\n", "  ci-gate-renamed:\n")),
    /release.yml must have the ci-gate job|publish must have needs/,
  );
});

test("smoke steps keep their shell, env and names, and the workflow sets no defaults or env", () => {
  const install = "      - name: Install the tarballs with npm into a clean prefix\n";
  const critical = "      - name: Navigate, snapshot, read, type, click and log in\n";
  const native = "      - name: turno-input is installed and checks out\n";
  for (const anchor of [install, critical, native]) assert.equal(workflow.split(anchor).length, 2, anchor);
  for (const anchor of [install, critical])
    assert.throws(
      () => checkSmoke(workflow.replace(anchor, `${anchor}        shell: true {0}\n`)),
      /may not set shell/,
    );
  assert.throws(
    () => checkSmoke(workflow.replace("\njobs:\n", "\ndefaults:\n  run:\n    shell: true {0}\n\njobs:\n")),
    /release.yml may not set defaults/,
  );
  // An env that could make a check pass without running it: at workflow level, or on a step.
  const hook = "NODE_OPTIONS: --import=./skip.mjs";
  assert.throws(
    () => checkSmoke(workflow.replace("\njobs:\n", `\nenv:\n  ${hook}\n\njobs:\n`)),
    /release.yml may not set env/,
  );
  for (const anchor of [install, critical, native])
    assert.throws(
      () => checkSmoke(workflow.replace(anchor, `${anchor}        env:\n          ${hook}\n`)),
      /must have env: none/,
    );
  const files = "          FILES: ${{ needs.build.outputs.files }}\n";
  assert.equal(workflow.split(files).length, 2, files);
  assert.throws(() => checkSmoke(workflow.replace(files, `${files}          ${hook}\n`)), /must have env: \{"FILES"/);
  assert.throws(() => checkSmoke(workflow.replace(files, "          FILES: other.tgz\n")), /must have env: \{"FILES"/);
  // A step renamed to carry another step's condition or continue-on-error leaves a name twice or
  // a required step missing.
  const twice = /must have exactly one step named/;
  assert.throws(() => checkSmoke(workflow.replace(install, native)), twice);
  assert.throws(() => checkSmoke(workflow.replace(install, critical)), twice);
  assert.throws(() => checkSmoke(workflow.replace(critical, "      - name: Something else\n")), twice);
  // The rule itself, with every other step in place: a step twice, and a step gone.
  const nativeStep = `${native}        if: runner.os == 'Linux' && runner.arch == 'X64'\n        run: node scripts/release-smoke.mjs "$RUNNER_TEMP/prefix" native\n`;
  assert.equal(workflow.split(nativeStep).length, 2, nativeStep);
  assert.throws(() => checkSmoke(workflow.replace(nativeStep, `${nativeStep}${nativeStep}`)), twice);
  assert.throws(() => checkSmoke(workflow.replace(nativeStep, "")), twice);
  const start = "      - name: The CLI and the MCP server start\n";
  assert.equal(workflow.split(start).length, 2, start);
  assert.throws(() => checkSmoke(workflow.replace(start, native)), twice);
  const startStep = `${start}        run: node scripts/release-smoke.mjs "$RUNNER_TEMP/prefix" start\n`;
  assert.equal(workflow.split(startStep).length, 2, startStep);
  assert.throws(() => checkSmoke(workflow.replace(startStep, "")), twice);
  // A condition that is not a string, on the critical step.
  for (const value of ["false", "null"])
    assert.throws(
      () => checkSmoke(workflow.replace(critical, `${critical}        if: ${value}\n`)),
      /may only carry no if:/,
    );
});

test("the steps that decide whether publish goes ahead run once, on every run, and fail their job", () => {
  const decide = [
    "      - name: Wait for ci passed\n",
    "      - run: node scripts/ci-green.mjs smoke-macos --wait-start 30\n",
    "      - name: ci still passed\n",
    "      - name: The macOS smoke did not fail since its gate\n",
  ];
  for (const anchor of decide) {
    assert.equal(workflow.split(anchor).length, 2, anchor);
    for (const [key, message] of [
      ["if: false", /may not carry if:/],
      ["if: always()", /may not carry if:/],
      ["continue-on-error: true", /may not continue on error/],
      ["shell: true {0}", /may not set shell/],
    ])
      assert.throws(
        () => checkSmoke(workflow.replace(anchor, `${anchor}        ${key}\n`)),
        message,
        `${anchor} ${key}`,
      );
  }
  // An env that could make the check pass without checking, on each deciding step.
  const token = "          GH_TOKEN: ${{ github.token }}\n";
  const hook = "          NODE_OPTIONS: --import=./skip.mjs\n";
  for (const anchor of decide) {
    const at = workflow.indexOf(anchor);
    const next = workflow.indexOf(token, at);
    const probe = `${workflow.slice(0, next)}${token}${hook}${workflow.slice(next + token.length)}`;
    assert.throws(() => checkSmoke(probe), /must have env:/, anchor);
  }
  // A deciding step run as an action instead, twice, or gone.
  const check = decide[3];
  const start = workflow.indexOf(check);
  const end = workflow.indexOf("\n      - ", start + 1) + 1;
  assert.ok(end > start, check);
  assert.throws(
    () =>
      checkSmoke(
        `${workflow.slice(0, start)}${check}        uses: ./.github/actions/nothing\n        env:\n${token}${workflow.slice(end)}`,
      ),
    /must be a run step/,
  );
  assert.throws(
    () => checkSmoke(`${workflow.slice(0, start)}${check}        env:\n${token}${workflow.slice(end)}`),
    /must be a run step/,
  );
  const macosRun = "      - run: node scripts/ci-green.mjs smoke-macos --wait-start 30\n";
  assert.throws(
    () => checkSmoke(workflow.replace(macosRun, `${macosRun}        uses: ./.github/actions/nothing\n`)),
    /must be a run step/,
  );
  assert.throws(
    () => checkSmoke(workflow.replace(macosRun, `${macosRun}        env:\n${token}${macosRun}`)),
    /exactly one step the ci-green smoke-macos step, got 2/,
  );
  assert.throws(
    () => checkSmoke(workflow.replace(macosRun, "      - run: node scripts/ci-green.mjs needs\n")),
    /exactly one step the ci-green smoke-macos step, got 0/,
  );
  const wait = "      - name: Wait for ci passed\n";
  assert.throws(
    () => checkSmoke(workflow.replace(wait, "      - name: Wait for ci\n")),
    /exactly one step "Wait for ci passed", got 0/,
  );
});

test("the macOS smoke keeps the name its gate and publish look for", () => {
  const name = "    name: smoke (macos-latest)\n";
  assert.equal(workflow.split(name).length, 2, name);
  assert.throws(() => checkSmoke(workflow.replace(name, "    name: smoke (macOS)\n")), /smoke-macos must be named/);
  assert.throws(() => checkSmoke(workflow.replace(name, "")), /smoke-macos must be named/);
  const pick = 'select(.name == "smoke (macos-latest)")';
  assert.equal(workflow.split(pick).length, 2, pick);
  assert.throws(
    () => checkSmoke(workflow.replace(pick, 'select(.name == "smoke (macOS)")')),
    /publish's macOS check must look for the job/,
  );
});

/** The text of `workflow` from `from` up to `to` (both found after `after`), or a failed test. */
function between(text, from, to, after = 0) {
  const start = text.indexOf(from, after);
  assert.notEqual(start, -1, from);
  const end = text.indexOf(to, start + from.length);
  assert.notEqual(end, -1, to);
  return [start, end];
}

test("a smoke without its verify or install step is refused by that step's name, every other step in place", () => {
  // The verify step moves to publish, which reads it through the alias, so the rest parses as it is.
  const [vStart, vEnd] = between(workflow, "      - &verify-release\n", "      # Every package of plan.json");
  const verify = workflow.slice(vStart, vEnd).replace("      - &verify-release\n        name:", "      - name:");
  const noVerify = changed(workflow.slice(0, vStart) + workflow.slice(vEnd), "      - *verify-release\n", verify);
  assert.throws(
    () => checkSmoke(noVerify),
    /^Error: smoke must have exactly one step named "The tarballs are the ones the build job packed"$/,
  );
  const [iStart, iEnd] = between(
    workflow,
    "      - name: Install the tarballs with npm into a clean prefix\n",
    "      - name: The CLI and the MCP server start\n",
  );
  const noInstall = workflow.slice(0, iStart) + workflow.slice(iEnd);
  assert.throws(
    () => checkSmoke(noInstall),
    /^Error: smoke must have exactly one step named "Install the tarballs with npm into a clean prefix"$/,
  );
});

test("an env on a registry starter in another job, or on a smoke uses step, is refused", () => {
  const hook = "NODE_OPTIONS: --import=./skip.mjs";
  const elsewhere = `  registry-elsewhere:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/local-registry.mjs release\n        env:\n          ${hook}\n\n`;
  assert.throws(
    () => checkSmoke(changed(workflow, "  publish:\n", `${elsewhere}  publish:\n`)),
    /^Error: registry-elsewhere step 1 must have env: none/,
  );
  const smoke = workflow.indexOf("\n  smoke:\n");
  for (const uses of ["      - uses: step-security/harden-runner@", "      - uses: actions/checkout@"]) {
    const at = workflow.indexOf(uses, smoke);
    assert.ok(at > smoke && at < workflow.indexOf("\n  smoke-macos:\n"), uses);
    const eol = workflow.indexOf("\n", at) + 1;
    const probe = `${workflow.slice(0, eol)}        env:\n          ${hook}\n${workflow.slice(eol)}`;
    assert.throws(() => checkSmoke(probe), /^Error: smoke step \d+ must have env: none/, uses);
  }
});

test("the deciding steps keep only their keys, the wait its id, and ci-gate its attempt output", () => {
  const decide = [
    "      - name: Wait for ci passed\n",
    "      - run: node scripts/ci-green.mjs smoke-macos --wait-start 30\n",
    "      - name: ci still passed\n",
    "      - name: The macOS smoke did not fail since its gate\n",
  ];
  for (const anchor of decide) {
    for (const key of ["working-directory: release", "timeout-minutes: 5"])
      assert.throws(
        () => checkSmoke(changed(workflow, anchor, `${anchor}        ${key}\n`)),
        new RegExp(`may only have name, id, env and run, got ${key.split(":")[0]}$`),
        `${anchor} ${key}`,
      );
    for (const key of ["If: false", "Continue-On-Error: true", "Env: {}", "Shell: true {0}"])
      assert.throws(
        () => checkSmoke(changed(workflow, anchor, `${anchor}        ${key}\n`)),
        new RegExp(`has the key "${key.split(":")[0]}": write keys in lower case$`),
        `${anchor} ${key}`,
      );
  }
  // A deciding step with no run, on the two that nothing reads again after the loop. The run block
  // ends at the next step or comment, or at the blank line before the next job.
  for (const anchor of [decide[0], decide[2]]) {
    const start = workflow.indexOf("        run: |\n", workflow.indexOf(anchor));
    const end = start + 1 + /\n(?: {6}[-#]|\n {2}\S)/.exec(workflow.slice(start + 1)).index + 1;
    const probe = workflow.slice(0, start) + workflow.slice(end);
    assert.match(workflow.slice(start, end), /^ {8}run: \|\n(?: {10}.*\n|\n)+$/, anchor);
    assert.throws(() => checkSmoke(probe), /must be a run step$/, anchor);
  }
  // The wait keeps `id: ci`; no other deciding step takes one.
  const id = "        id: ci\n";
  assert.equal(workflow.split(id).length, 2, id);
  assert.throws(
    () => checkSmoke(changed(workflow, id, "        id: wait\n")),
    /"Wait for ci passed" must have id: ci, got "wait"$/,
  );
  assert.throws(() => checkSmoke(changed(workflow, id, "")), /"Wait for ci passed" must have id: ci, got undefined$/);
  assert.throws(
    () => checkSmoke(changed(workflow, decide[2], `${decide[2]}        id: ci\n`)),
    /"ci still passed" must have id: none, got "ci"$/,
  );
  // ci-gate's output is the attempt the wait found, which publish's "ci still passed" checks.
  const output = "      attempt: ${{ steps.ci.outputs.attempt }}\n";
  assert.equal(workflow.split(output).length, 2, output);
  for (const other of [
    "      attempt: '1'\n",
    "      attempt: ${{ steps.other.outputs.attempt }}\n",
    `${output}      extra: x\n`,
  ])
    assert.throws(() => checkSmoke(changed(workflow, output, other)), /^Error: ci-gate must have outputs:/, other);
});

test("a key written in capitals is refused on the workflow, a job or a step", () => {
  const lower = /write keys in lower case$/;
  assert.throws(() => checkSmoke(changed(workflow, "\njobs:\n", "\nEnv:\n  X: y\n\njobs:\n")), lower);
  for (const id of ["smoke", "smoke-macos", "smoke-macos-gate", "ci-gate", "publish"])
    for (const key of ["If: always()", "Continue-On-Error: true", "Needs: []"])
      assert.throws(
        () => checkSmoke(changed(workflow, `\n  ${id}:\n`, `\n  ${id}:\n    ${key}\n`)),
        new RegExp(`job ${id} has the key "${key.split(":")[0]}"`),
        `${id} ${key}`,
      );
  const install = "      - name: Install the tarballs with npm into a clean prefix\n";
  for (const key of ["Env: {NODE_OPTIONS: --import=./skip.mjs}", "If: false", "Shell: true {0}"])
    assert.throws(
      () => checkSmoke(changed(workflow, install, `${install}        ${key}\n`)),
      new RegExp(`smoke step \\d+ has the key "${key.split(":")[0]}"`),
      key,
    );
});

// #1142: the macOS smoke that GitHub gave no runner runs again in release-smoke-macos.yml, outside
// release.yml's concurrency group, with the release smoke's own steps.
test("the late macOS smoke stays outside the release concurrency group", () => {
  assert.doesNotThrow(() => checkLateSmoke(workflow, late));
  const group = "  group: release-smoke-macos-${{ inputs.run-id }}\n";
  assert.ok(late.includes(group));
  for (const moved of ["  group: release-${{ github.ref }}\n", "  group: release-refs/heads/main\n"])
    assert.throws(() => checkLateSmoke(workflow, late.replace(group, moved)), /concurrency/, moved);
  assert.throws(
    () => checkLateSmoke(workflow, late.replace("on:\n", "on:\n  workflow_call:\n")),
    /workflow_dispatch only/,
  );
  const called =
    "  late:\n    uses: ./.github/workflows/release-smoke-macos.yml\n    with:\n      run-id: x\n\n  publish:\n";
  assert.throws(() => checkLateSmoke(workflow.replace("  publish:\n", called), late), /inside the release concurrency/);
  for (const [from, to] of [
    ["      actions: read # download", "      actions: write # download"],
    ["      contents: read # check out", "      contents: read # check out\n      id-token: write #"],
    ["          SHA: ${{ inputs.sha }}\n", "          SHA: ${{ inputs.sha }}\n          T: ${{ secrets.T }}\n"],
    ["    runs-on: macos-latest\n", "    runs-on: macos-latest\n    continue-on-error: true\n"],
    ["    runs-on: macos-latest\n", "    runs-on: ubuntu-latest\n"],
    ["    runs-on: macos-latest\n", "    runs-on: macos-latest\n    environment: release\n"],
    [
      "    runs-on: macos-latest\n",
      "    runs-on: macos-latest\n    concurrency:\n      group: release-${{ github.ref }}\n",
    ],
  ])
    assert.throws(() => checkLateSmoke(workflow, late.replace(from, to)), undefined, to);
});

test("the late macOS smoke runs the release smoke's steps, and drifts with them or not at all", () => {
  // A change to the release smoke alone, to the late copy alone, or to the build's files step.
  const critical = 'node scripts/release-smoke.mjs "$RUNNER_TEMP/prefix" critical';
  assert.throws(() => checkLateSmoke(workflow.replace(critical, `${critical} --fast`), late), /step 10/);
  assert.throws(() => checkLateSmoke(workflow, late.replace(critical, `${critical} --fast`)), /step 10/);
  const both = (text) => text.replace(critical, `${critical} --fast`);
  assert.doesNotThrow(() => checkLateSmoke(both(workflow), both(late)));
  const files = "jq -c 'map({tarball, sha256})' release/plan.json";
  assert.throws(() => checkLateSmoke(workflow, late.replace(files, `${files} | head -1`)), /step 5/);
  assert.throws(() =>
    checkLateSmoke(
      workflow,
      late.replace("          path: release\n          run-id", "          path: x\n          run-id"),
    ),
  );
  assert.throws(() => checkLateSmoke(workflow, late.replace("          ref: ${{ inputs.sha }}\n", "")));
  assert.throws(() =>
    checkLateSmoke(workflow, late.replace("      - name: A release run and a commit\n", "      - name: Inputs\n")),
  );
  const verify = "FILES: ${{ steps.files.outputs.files }}";
  assert.throws(() => checkLateSmoke(workflow, late.replace(verify, "FILES: '[]'")), /step 6/);
});

test("the guard holds the input check's script, which reads the inputs only through env", () => {
  const script = /( {8}run: \|\n)( {10}case "\$RUN"[\s\S]*? {10}fi\n)/.exec(late);
  assert.ok(script, "the input check's script");
  const swap = (text) => late.replace(script[0], `${script[1]}${text}`);
  assert.throws(() => checkLateSmoke(workflow, swap("          true\n")), /must run exactly/);
  const injected = script[0].replace("got '$SHA'", "got '${{ inputs.sha }}'");
  assert.throws(() => checkLateSmoke(workflow, late.replace(script[0], injected)), /through env/);
});

test("the late macOS smoke takes a run id and a full commit sha, and nothing else", () => {
  const job = parse(late).jobs["smoke-macos"];
  const step = job.steps[0];
  // As the runner runs a step on macOS: bash -e, with no pipefail.
  const run = (RUN, SHA) =>
    spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", step.run], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, RUN, SHA },
    });
  assert.equal(run("52245671013", "a".repeat(40)).status, 0);
  for (const id of ["", "12a", "-1", "1 2", "$(id)"])
    assert.match(run(id, "a".repeat(40)).stdout, /run-id must be a run id/, JSON.stringify(id));
  for (const sha of ["", "a".repeat(39), "A".repeat(40), "main", `${"a".repeat(40)} `, "refs/heads/main"])
    assert.match(run("1", sha).stdout, /sha must be a full commit sha/, JSON.stringify(sha));
});
