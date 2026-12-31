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

test("zizmor ignores the global install from its step's run header", () => {
  // A comment inside a run block is shell, which zizmor does not read; the step's `run:` header
  // is a YAML comment it honours, and it moves with the step instead of with a line number.
  const config = readFileSync(new URL("../.github/zizmor.yml", import.meta.url), "utf8");
  assert.deepEqual(
    [...config.matchAll(/^\s*-\s*(\S+)/gm)].map((match) => match[1]),
    [],
  );
  const lines = workflow.split("\n");
  const install = lines.findIndex((line) => line.includes("npm install --global --prefix"));
  assert.notEqual(install, -1);
  assert.match(lines[install + 1], /--cache .*--no-audit --no-fund/);
  const header = lines.findLastIndex((line, at) => at < install && line.startsWith("        run:"), install);
  const step = lines.findLastIndex((line, at) => at < install && line.startsWith("      - "), install);
  assert.ok(step !== -1 && header > step, "the install belongs to a step with a run block");
  assert.match(lines[header], /^\s+run: \| # zizmor: ignore\[adhoc-packages\]$/);
});

test("release smoke guard checks resolved aliases and inherited secrets", () => {
  for (const anchor of ["_i", "1", "é"]) {
    const changed = workflow
      .replace(
        "        run: | # zizmor: ignore[adhoc-packages]\n          node scripts/local-registry.mjs",
        `        run: &${anchor} | # zizmor: ignore[adhoc-packages]\n          node scripts/local-registry.mjs`,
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
