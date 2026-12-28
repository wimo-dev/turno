import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MACOS_LEFT_OUT, MACOS_PATHS, macosReason } from "./macos-scope.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

test("macos scope: every listed path exists, once, with a reason, and runs macOS by itself", () => {
  const paths = MACOS_PATHS.map((entry) => entry.path);
  assert.equal(new Set(paths).size, paths.length, "a path is listed twice");
  for (const { path, why } of MACOS_PATHS) {
    assert.ok(existsSync(join(root, path)), `${path} is listed but does not exist: rename or drop it`);
    assert.ok(why.length > 5, `${path} has no reason`);
    assert.equal(macosReason(["README.md", path]), `${path}: ${why}`);
  }
});

// What goes in MACOS_LEFT_OUT and why: its comment in macos-scope.mjs. The signs, outside comment
// lines: in source, darwin (any case) or a macOS tool, command or location; in a test, the host's
// platform and darwin on one line.
const SOURCE_SIGN =
  /\bdarwin\b|\b(launchctl|osascript|pbcopy|pbpaste|scutil|sysctl|lsof|plutil|codesign|xattr|networksetup|lstart)\b|Library\/|\/Applications|\.plist\b|(find|add|delete)-generic-password/i;
const TEST_SIGN =
  /(process\.platform|platform\(\)|os\.type\(\)).*darwin|darwin.*(process\.platform|platform\(\)|os\.type\(\))/i;
// Listed files neither scan can find: they reach macOS through a helper, a modifier name or a
// timing, or stand in for a macOS command, or decide what the check runs.
const BEYOND_SCAN = [
  ".github/workflows/ci.yml",
  "packages/browser/src/action-wait.ts",
  "packages/browser/src/human-input.ts",
  "packages/browser/src/playwright-sockets.ts",
  "packages/browser/test/helpers/chrome.ts",
  "packages/browser/test/helpers/global-setup.ts",
  "packages/core/src/process.ts",
  "packages/core/test/helpers/global-setup.ts",
  "packages/core/test/process.test.ts",
  "packages/turno/test/browser-do-chrome.test.ts",
  "packages/turno/test/helpers/global-setup.ts",
  "scripts/macos-scope.mjs",
];

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) yield path;
  }
}

/** The files under each package's `folder` with a line, not a comment, that matches `sign`. */
function scan(folder, sign) {
  const found = [];
  for (const pkg of readdirSync(join(root, "packages"))) {
    const dir = join(root, "packages", pkg, folder);
    if (!existsSync(dir)) continue;
    for (const file of files(dir)) {
      const lines = readFileSync(file, "utf8").split("\n");
      if (lines.some((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && sign.test(line)))
        found.push(file.slice(root.length).split("\\").join("/"));
    }
  }
  return found;
}

test("macos scope: every file that names macOS is listed or left out with a reason, and the scans see the list", () => {
  const listed = MACOS_PATHS.map((entry) => entry.path);
  const leftOut = MACOS_LEFT_OUT.map((entry) => entry.path);
  for (const { path, why } of MACOS_LEFT_OUT) {
    assert.ok(why.length > 5, `${path} has no reason`);
    assert.ok(!listed.includes(path), `${path} is both listed and left out`);
  }
  const found = [...scan("src", SOURCE_SIGN), ...scan("test", TEST_SIGN)];
  const unsorted = found.filter((path) => !listed.includes(path) && !leftOut.includes(path));
  assert.deepEqual(unsorted, [], "list each in scripts/macos-scope.mjs, or leave it out there with a reason");
  for (const path of leftOut)
    assert.ok(found.includes(path), `${path} no longer names macOS: drop it from MACOS_LEFT_OUT`);
  // Every other listed file is one the scans find, so a renamed or swapped entry fails here.
  assert.deepEqual(listed.filter((path) => !found.includes(path)).sort(), BEYOND_SCAN);
});

test("macos scope: each term of the scans matches on its own", () => {
  for (const line of [
    'if (platform === "Darwin") {',
    'run("launchctl", ["bootout"]);',
    'execFile("osascript", ["-e", script]);',
    'execFile("pbcopy");',
    'execFile("pbpaste");',
    'execFile("scutil", ["--proxy"]);',
    'execFile("sysctl", ["-n", key]);',
    'execFile("lsof", ["-p", pid]);',
    'execFile("plutil", ["-lint", file]);',
    'execFile("codesign", ["-dv", app]);',
    'execFile("xattr", ["-d", attr, file]);',
    'execFile("networksetup", ["-listallnetworkservices"]);',
    'ps(["-o", "lstart="]);',
    'join(home, "Library/LaunchAgents");',
    'const apps = "/Applications";',
    "const plist = `${label}.plist`;",
    'run(keychainTool, ["find-generic-password", "-s", name]);',
  ])
    assert.match(line, SOURCE_SIGN, line);
  for (const line of ['open(url, "_blank");', "const darwinLevel = level;"])
    assert.doesNotMatch(line, SOURCE_SIGN, line);
  for (const line of [
    'it.skipIf(process.platform !== "darwin")("x", () => {});',
    'if (os.type() === "Darwin") return;',
    'const mac = platform() === "darwin";',
  ])
    assert.match(line, TEST_SIGN, line);
  assert.doesNotMatch('expect(stopCommand(123, "darwin")).toBe("kill 123");', TEST_SIGN);
});

test("macos scope: a listed path runs macOS, anything else does not", () => {
  // A prefix, a suffix, the same name elsewhere, the lockfile, a left-out file.
  const elsewhere = [
    "packages/turno/src/mcpd/launchd",
    "packages/turno/src/mcpd/launchd.ts.orig",
    "src/mcpd/launchd.ts",
    "pnpm-lock.yaml",
    "packages/turno/src/cli/commands/doctor.ts",
  ];
  assert.equal(macosReason(elsewhere), undefined);
  assert.equal(macosReason([]), undefined);
});

test("macos scope: the command reads NUL-separated paths and prints the reason, or nothing; anything else fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "macos-scope-"));
  const script = join(root, "scripts/macos-scope.mjs");
  const run = (paths) => {
    writeFileSync(join(dir, "changed"), paths.map((p) => `${p}\0`).join(""));
    return execFileSync(process.execPath, [script, join(dir, "changed")], { encoding: "utf8" });
  };
  assert.equal(
    run(["docs/a b.md", "packages/core/src/secrets.ts"]),
    `${macosReason(["packages/core/src/secrets.ts"])}\n`,
  );
  assert.equal(run(["docs/RELEASING.md"]), "");
  assert.equal(run([]), "");
  const status = (...args) => spawnSync(process.execPath, [script, ...args], { stdio: "ignore" }).status;
  assert.equal(status(join(dir, "missing")), 1);
  assert.equal(status(), 2);
  // Paths one per line (git diff without -z) would match nothing: an error, not "no macOS".
  writeFileSync(join(dir, "lines"), "docs/a.md\npackages/core/src/secrets.ts\n");
  assert.equal(status(join(dir, "lines")), 1);
});

// The whole hand-off, pinned: the scope job's header with its output, the step that turns the
// diff and the label into run=true, and check-macos's condition (it runs when the scope job did
// not succeed, so the scope job must not be allowed to fail as a success).
const SCOPE_HEADER = `  macos-scope:
    name: macos scope
    if: (github.event_name == 'pull_request' || github.event_name == 'merge_group')
    runs-on: \${{ vars.LINUX_RUNNER_ROUTE == 'self-hosted' && (github.repository == 'wimo-dev/turno' || github.repository == 'wimo-dev/turno-browser') && ((github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]')) && 'turno-linux-self-hosted' || 'ubuntu-latest' }}
    permissions:
      contents: read # check out the code and diff it against the base
    outputs:
      run: \${{ steps.scope.outputs.run }}
    steps:
`;
const SCOPE_STEP = `      - name: Does the change need macOS
        id: scope
        # bash -eo pipefail whatever the defaults say, so a failing command stops the job.
        shell: bash
        env:
          BASE: \${{ github.event.pull_request.base.sha }}
          QUEUED_ON: \${{ github.event.merge_group.base_ref }}
          LABELED: \${{ contains(github.event.pull_request.labels.*.name, 'macos') }}
        run: |
          # A merge group compares with main's tip, fetched now (see macos-scope); no tip, no base.
          if [ -n "$QUEUED_ON" ]; then BASE=$(git fetch --no-tags --depth=1 origin "$QUEUED_ON" && git rev-parse FETCH_HEAD) || BASE=""; fi
          # Fails closed: without a base to compare with, the check runs.
          if [ -z "$BASE" ]; then echo "run=true" >> "$GITHUB_OUTPUT"; echo "macOS check runs: no base."; exit 0; fi
          git fetch --no-tags --depth=1 origin "$BASE"
          # Written to a file first so that a failing diff stops the job, and the check then runs.
          git diff -z --no-renames --name-only "$BASE" HEAD > "$RUNNER_TEMP/changed"
          why=""
          if [ "$LABELED" = "true" ]; then why="the macos label"; fi
          # Fails closed as well: a list the script cannot read stops the job.
          if [ -z "$why" ]; then why=$(node scripts/macos-scope.mjs "$RUNNER_TEMP/changed"); fi
          if [ -n "$why" ]; then
            echo "run=true" >> "$GITHUB_OUTPUT"
            echo "macOS check runs: $why."
          else
            echo "macOS check skipped: nothing in this change behaves differently on macOS."
          fi

`;
const CHECK_IF =
  "    if: ${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && !cancelled() && (needs.macos-scope.result != 'success' || needs.macos-scope.outputs.run == 'true') && !(github.head_ref == 'changeset-release/main' && github.event.pull_request.head.repo.full_name == github.repository) }}\n";

test("macos scope: ci.yml's scope job, its step and check-macos's condition are as pinned", () => {
  const yml = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  for (const part of [SCOPE_HEADER, SCOPE_STEP, CHECK_IF]) assert.equal(yml.split(part).length, 2, part);
  // The job ends where the next one starts: the next line indented two spaces, not a comment.
  const start = yml.indexOf(SCOPE_HEADER);
  const job = yml.slice(start, start + 2 + yml.slice(start + 1).search(/\n {2}[^\s#]/));
  assert.ok(job.includes(SCOPE_STEP));
  assert.doesNotMatch(job, /continue-on-error/);
});
