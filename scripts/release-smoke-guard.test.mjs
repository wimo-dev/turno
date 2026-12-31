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

test("zizmor ignores only the line of the global install", () => {
  const config = readFileSync(new URL("../.github/zizmor.yml", import.meta.url), "utf8");
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line.includes("npm install --global --prefix"));
  assert.notEqual(start, -1);
  assert.match(lines[start + 1], /--cache .*--no-audit --no-fund/);
  const ignores = [...config.matchAll(/^\s*-\s*(\S+)/gm)].map((match) => match[1]);
  // A branch that inserts steps above the install moves it: its line is the one to ignore. The
  // line main had before the branch (475) may stay next to it, nothing else.
  assert.ok(
    ignores.includes(`release.yml:${start + 1}`),
    `zizmor must ignore release.yml:${start + 1}, the line the install is on; it ignores ${ignores.join(", ")}`,
  );
  assert.deepEqual(
    ignores.filter((entry) => entry !== "release.yml:475"),
    [`release.yml:${start + 1}`],
  );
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
