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
