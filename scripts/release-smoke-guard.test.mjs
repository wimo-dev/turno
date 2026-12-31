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

test("smoke steps and steps that start the local registry have only runner conditions", () => {
  const harden = "        if: runner.os == 'Linux'\n";
  assert.ok(workflow.includes(harden));
  for (const condition of [
    "${{ secrets.TOKEN != '' }}",
    "secrets.TOKEN != ''",
    "github.event_name == 'push'",
    "inputs.skip != 'true'",
    "vars.SMOKE == 'off'",
    "${{ runner.os == 'Linux' }}",
    "runner.os == 'Linux' || true",
    "false",
    "always()",
  ])
    assert.throws(
      () => checkSmoke(workflow.replace(harden, `        if: ${JSON.stringify(condition)}\n`)),
      /runner\.os or runner\.arch condition/,
      condition,
    );
  assert.doesNotThrow(() =>
    checkSmoke(workflow.replace(harden, "        if: runner.os == 'Linux' && runner.arch == 'ARM64'\n")),
  );
  // A step that starts the local registry, in any job.
  const start = "      - name: Install the tarballs with npm into a clean prefix\n";
  assert.ok(workflow.includes(start));
  assert.throws(
    () => checkSmoke(workflow.replace(start, `${start}        if: github.event_name == 'push'\n`)),
    /runner\.os or runner\.arch condition/,
  );
  const elsewhere =
    "  registry-elsewhere:\n    runs-on: ubuntu-latest\n    steps:\n      - if: ${{ secrets.X }}\n        run: node scripts/local-registry.mjs release\n\n";
  assert.throws(
    () => checkSmoke(workflow.replace("  publish:\n", `${elsewhere}  publish:\n`)),
    /registry-elsewhere step 1 may only have a runner\.os or runner\.arch condition/,
  );
});
