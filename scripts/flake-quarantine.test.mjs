import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { postWarnings } from "./flake-quarantine-warn.mjs";
import { expiringSoon, quarantineProblems, readQuarantine } from "./flake-quarantine.mjs";

const entry = {
  file: "packages/browser/test/call-watchdog.test.ts",
  name: "call watchdog and dialogs > a test",
  tracking: "https://github.com/wimo-dev/turno-browser/issues/1",
  pr: null,
  added: "2026-12-13",
};
const on = (day) => new Date(`${day}T12:00:00Z`);

test("the checked-in list is well formed (its expiry is the script's own check)", () => {
  const problems = quarantineProblems(readQuarantine()).filter((p) => !p.endsWith("no pull request fixes it yet"));
  assert.deepEqual(problems, []);
});

test("Vitest skips quarantined cases for releases, retries them otherwise, and rejects stale names", (t) => {
  const root = mkdtempSync(join(tmpdir(), "turno-quarantine-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const require = createRequire(new URL("../packages/core/package.json", import.meta.url));
  const vitest = dirname(require.resolve("vitest/package.json"));
  for (const dir of ["node_modules", "scripts", "packages/core/test", "home"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  symlinkSync(vitest, join(root, "node_modules/vitest"), "junction");
  for (const name of ["flake-quarantine-setup.mjs", "flake-quarantine.mjs"]) {
    copyFileSync(new URL(name, import.meta.url), join(root, "scripts", name));
  }
  const fixture = "packages/core/test/quarantine-fixture.test.ts";
  writeFileSync(
    join(root, fixture),
    `
    import { appendFileSync } from "node:fs";
    import { test } from "vitest";
    let attempts = 0;
    test("listed case", () => {
      appendFileSync("calls", "listed\\n");
      if (++attempts === 1) throw new Error("first attempt");
    });
    test("unlisted case", () => appendFileSync("calls", "unlisted\\n"));
  `,
  );
  writeFileSync(
    join(root, "vitest.config.mjs"),
    `
    export default { test: { setupFiles: ["./scripts/flake-quarantine-setup.mjs"], pool: "forks" } };
  `,
  );

  function run(skip, names) {
    const calls = join(root, "calls");
    const report = join(root, "report.json");
    writeFileSync(calls, "");
    rmSync(report, { force: true });
    writeFileSync(
      join(root, "scripts/flake-quarantine.json"),
      JSON.stringify(names.map((name) => ({ file: fixture, name }))),
    );
    const env = { ...process.env, HOME: join(root, "home") };
    delete env.CI_SKIP_QUARANTINED;
    if (skip) env.CI_SKIP_QUARANTINED = "1";
    const result = spawnSync(
      process.execPath,
      [join(vitest, "vitest.mjs"), "run", fixture, "--reporter=json", "--outputFile", report],
      { cwd: root, encoding: "utf8", env },
    );
    assert.ifError(result.error);
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    return {
      status: result.status,
      report: JSON.parse(readFileSync(report, "utf8")),
      calls: readFileSync(calls, "utf8"),
    };
  }

  for (const skip of [true, false]) {
    const result = run(skip, ["listed case"]);
    assert.equal(result.status, 0, JSON.stringify(result.report));
    const cases = result.report.testResults[0].assertionResults.map(({ title, status }) => [title, status]);
    assert.deepEqual(cases, [
      ["listed case", skip ? "skipped" : "passed"],
      ["unlisted case", "passed"],
    ]);
    assert.equal(result.calls, skip ? "unlisted\n" : "listed\nlisted\nunlisted\n");

    const stale = run(skip, ["listed case", "stale case"]);
    assert.equal(stale.status, 1);
    assert.match(stale.report.testResults[0].message, /lists tests that .* does not have: "stale case"/);
    assert.equal(stale.calls, "");
  }
});

test("an entry without a pull request expires after 7 days, naming the entry", () => {
  assert.deepEqual(quarantineProblems([entry], on("2026-12-20")), []);
  assert.deepEqual(quarantineProblems([entry], on("2026-12-21")), [
    "entry 1 (packages/browser/test/call-watchdog.test.ts > call watchdog and dialogs > a test): " +
      "quarantined 8 days ago (2026-12-13) and no pull request fixes it yet",
  ]);
});

test("an entry with a pull request does not expire", () => {
  const pr = "https://github.com/wimo-dev/turno-browser/pull/1";
  assert.deepEqual(quarantineProblems([{ ...entry, pr }], on("2027-02-01")), []);
});

test("refuses a malformed entry", () => {
  const today = on("2026-12-13");
  for (const bad of [
    { file: "packages/nope.test.ts" },
    { file: "./packages/browser/test/call-watchdog.test.ts" },
    { file: "packages\\browser\\test\\call-watchdog.test.ts" },
    { file: "packages/browser/test/../test/call-watchdog.test.ts" },
    { file: "packages/browser/test" },
    { file: "scripts/flake-quarantine.test.mjs" },
    { name: " " },
    { tracking: "backlog B1" },
    { tracking: "https://github.com/someone/else/issues/1" },
    { tracking: ["https://github.com/wimo-dev/turno-browser/issues/1"] },
    { pr: ["https://github.com/wimo-dev/turno-browser/pull/1"] },
    { pr: "#1" },
    { added: "13-12-2026" },
    { added: "2026-02-30" },
    { added: "2026-12-14" },
  ]) {
    assert.equal(quarantineProblems([{ ...entry, ...bad }], today).length, 1, JSON.stringify(bad));
  }
  const pr = "https://github.com/wimo-dev/turno-browser/pull/2";
  assert.deepEqual(quarantineProblems([{ ...entry, tracking: pr, pr }], today), []);
});

const warning = { file: entry.file, name: entry.name, tracking: entry.tracking, expiry: "2026-12-21", daysLeft: 2 };

test("warnings count UTC days until the first invalid day", () => {
  for (const [day, daysLeft] of [
    [18, 0],
    [19, 2],
    [20, 1],
    [21, 0],
  ]) {
    const today = on(`2026-12-${day}`);
    assert.deepEqual(expiringSoon([entry], 2, today), daysLeft ? [{ ...warning, daysLeft }] : []);
    assert.equal(expiringSoon([entry], 1, today).length, Number(daysLeft === 1));
  }
  const midnight = Date.parse("2026-12-19T00:00:00Z");
  assert.deepEqual(expiringSoon([entry], 2, new Date(midnight - 1)), []);
  assert.deepEqual(expiringSoon([entry], 2, new Date(midnight)), [warning]);
});

test("only valid unlinked entries appear in file order", (t) => {
  const today = on("2026-12-19");
  const errors = t.mock.method(console, "error", () => {});
  assert.deepEqual(expiringSoon([], 2, today), []);
  const mixed = [
    entry,
    { ...entry, added: "2026-02-30" },
    { ...entry, added: "2026-12-20" },
    { ...entry, pr: "https://github.com/wimo-dev/turno-browser/pull/1" },
    { ...entry, name: "last" },
  ];
  assert.deepEqual(expiringSoon(mixed, 2, today), [warning, { ...warning, name: "last" }]);
  assert.equal(errors.mock.callCount(), 2);
});

test("the warning CLI prints JSON and rejects invalid windows", () => {
  const script = fileURLToPath(new URL("./flake-quarantine.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  for (const days of [1, 2, 7]) {
    const result = run("--warn-days", String(days));
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), expiringSoon(readQuarantine(), days));
  }
  for (const args of [[], ["0"], ["8"], ["1.5"], ["2", "extra"]]) {
    assert.equal(run("--warn-days", ...args).status, 1);
  }
  assert.equal(run("--unknown").status, 1);
});

test("only bot markers count and a failed history read prevents posting", () => {
  const comments = [];
  const posts = [];
  const gh = (args) => {
    if (args.includes("--paginate")) return JSON.stringify([comments, []]);
    posts.push(args.at(-1));
  };
  postWarnings([warning, warning], gh, "wimo-dev/turno-browser");
  assert.equal(posts[0].split("<!-- quarantine:").length, 2);
  const key = Buffer.from(JSON.stringify([entry.file, entry.name, warning.expiry])).toString("base64url");
  assert.ok(posts[0].includes(`<!-- quarantine:${key} -->`));
  comments.push({ user: { login: "alice" }, body: posts[0] });
  postWarnings([warning], gh, "wimo-dev/turno-browser");
  assert.equal(posts.length, 2);
  comments.push({ user: { login: "github-actions[bot]" }, body: posts[0] });
  const next = [
    { ...warning, daysLeft: 1 },
    { ...warning, name: "second" },
    { ...warning, name: "third" },
  ];
  postWarnings(next, gh, "wimo-dev/turno-browser");
  assert.ok(!posts[2].includes(entry.name));
  assert.match(posts[2], /second.*third/s);
  comments.push({ user: comments[1].user, body: posts[2] });
  postWarnings(next, gh, "wimo-dev/turno-browser");
  assert.equal(posts.length, 3);
  let calls = 0;
  assert.throws(
    () =>
      postWarnings(
        next,
        () => {
          calls++;
          throw new Error("read failed");
        },
        "wimo-dev/turno-browser",
      ),
    /read failed/,
  );
  assert.equal(calls, 1);
});

test("quarantine links and warning destinations use this repository", () => {
  assert.throws(() => postWarnings([warning], null, "other/turno"), /Unexpected quarantine repository/);
  const repo = "wimo-dev/turno-browser";
  const base = `https://github.com/${repo}`;
  const item = { ...entry, tracking: `${base}/issues/1`, pr: `${base}/pull/2` };
  assert.deepEqual(quarantineProblems([item], on("2026-12-20")), []);
  const calls = [];
  postWarnings(
    [warning],
    (args) => {
      calls.push(args);
      return "[]";
    },
    repo,
  );
  assert.equal(calls.length, 2);
  for (const args of calls) assert.ok(args.includes(`repos/${repo}/issues/665/comments`));
});
