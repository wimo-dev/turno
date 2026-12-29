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

test("release smoke guard rejects new step or run anchors", () => {
  const extraStep = workflow.replace(
    "      - &verify-release",
    "      - &extra-step\n        run: echo ok\n      - &verify-release",
  );
  assert.throws(() => checkSmoke(extraStep), /review the zizmor ignore/i);
  const extraRun = workflow.replace(
    "        run: |\n          node scripts/local-registry.mjs",
    "        run: &install |\n          node scripts/local-registry.mjs",
  );
  assert.throws(() => checkSmoke(extraRun), /review the zizmor ignore/i);
});
