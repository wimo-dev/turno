import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkSmoke } from "./release-smoke-guard.mjs";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");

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

test("zizmor ignores only the first line of the global install", () => {
  const config = readFileSync(new URL("../.github/zizmor.yml", import.meta.url), "utf8");
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line.includes("npm install --global --prefix"));
  assert.notEqual(start, -1);
  assert.match(lines[start + 1], /--cache .*--no-audit --no-fund/);
  const ignores = [...config.matchAll(/^\s*-\s*(\S+)/gm)].map((match) => match[1]);
  assert.deepEqual(ignores, [`release.yml:${start + 1}`]);
});

test("release smoke guard checks resolved aliases and inherited secrets", () => {
  for (const anchor of ["_i", "1", "é"]) {
    const changed = workflow
      .replace(
        "        run: |\n          node scripts/local-registry.mjs",
        `        run: &${anchor} |\n          node scripts/local-registry.mjs`,
      )
      .replace("  publish:\n", `  extra:\n    runs-on: ubuntu-latest\n    steps: [{run: *${anchor}}]\n\n  publish:\n`);
    assert.throws(() => checkSmoke(changed), /Review the zizmor ignore/, anchor);
  }
  const flow = workflow.replace(
    "  publish:\n",
    '  extra: {"runs-on":"ubuntu-latest", "steps":*smoke-steps}\n\n  publish:\n',
  );
  assert.throws(() => checkSmoke(flow), /Review the zizmor ignore/);
  const moved = workflow
    .replace("      - &verify-release\n", "      -\n")
    .replace(
      "      - name: Install the tarballs with npm into a clean prefix",
      "      - &verify-release\n        name: Install the tarballs with npm into a clean prefix",
    );
  assert.throws(() => checkSmoke(moved), /Review the zizmor ignore/);
  for (const inherited of [
    "env:\n  TOKEN: ${{ secrets.NPM_TOKEN }}\n\n",
    "defaults:\n  run:\n    working-directory: ${{ secrets.PATH }}\n\n",
  ])
    assert.throws(() => checkSmoke(workflow.replace("jobs:\n", `${inherited}jobs:\n`)), /must not use secrets/);
});

test("smoke steps and steps that start the local registry run on the Linux smoke runner, and fail there", () => {
  const harden = "        if: runner.os == 'Linux'\n";
  const critical = "      - name: Navigate, snapshot, read, type, click and log in\n";
  const install = "      - name: Install the tarballs with npm into a clean prefix\n";
  for (const anchor of [harden, critical, install]) assert.equal(workflow.split(anchor).length, 2, anchor);
  const refused = /may only run on the Linux smoke runner's own condition/;
  for (const condition of [
    "${{ secrets.TOKEN != '' }}",
    "secrets.TOKEN != ''",
    "github.event_name == 'push'",
    "inputs.skip != 'true'",
    "vars.SMOKE == 'off'",
    "${{ runner.os == 'Linux' }}",
    "runner.os == 'Linux' || true",
    "runner.os == 'macOS'",
    "runner.os == 'Windows'",
    "runner.os == 'Linux' && runner.os == 'macOS'",
    "runner.arch == 'Nope'",
    "false",
    "always()",
  ]) {
    const quoted = JSON.stringify(condition);
    assert.throws(() => checkSmoke(workflow.replace(harden, `        if: ${quoted}\n`)), refused, condition);
    assert.throws(
      () => checkSmoke(workflow.replace(critical, `${critical}        if: ${quoted}\n`)),
      refused,
      condition,
    );
    assert.throws(() => checkSmoke(workflow.replace(install, `${install}        if: ${quoted}\n`)), refused, condition);
  }
  // Conditions that are not strings: a YAML boolean, a number, null.
  for (const value of ["false", "0", "null", "~"])
    assert.throws(() => checkSmoke(workflow.replace(harden, `        if: ${value}\n`)), refused, value);
  assert.doesNotThrow(() =>
    checkSmoke(workflow.replace(harden, "        if: runner.os == 'Linux' && runner.arch == 'X64'\n")),
  );
  // A step that starts the local registry, in another job.
  const elsewhere =
    "  registry-elsewhere:\n    runs-on: ubuntu-latest\n    steps:\n      - if: ${{ secrets.X }}\n        run: node scripts/local-registry.mjs release\n\n";
  assert.throws(
    () => checkSmoke(workflow.replace("  publish:\n", `${elsewhere}  publish:\n`)),
    /registry-elsewhere step 1 may only run on the Linux smoke runner's own condition/,
  );
  // continue-on-error: only macOS's.
  const lenient = /may only continue on error on macOS/;
  for (const value of ["true", "${{ true }}", "${{ vars.X == 'y' }}", "${{ runner.os == 'Linux' }}"])
    assert.throws(
      () => checkSmoke(workflow.replace(install, `${install}        continue-on-error: ${value}\n`)),
      lenient,
      value,
    );
  assert.match(workflow, /\n {8}continue-on-error: \$\{\{ runner\.os == 'macOS' \}\}\n/);
});
