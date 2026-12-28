// Unit tests for the evaluation suite's pure parts. Run by `pnpm check` (node --test); no
// browser, no network.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  BUILTIN,
  configProblems,
  knownConfigs,
  readConfigsFile,
  resolveConfig,
  taskConfig,
  withoutOptional,
} from "./lib/configs.mjs";
import { LIMITS, gate, rerunTasks } from "./gate.mjs";
import { cadenceOf, quantile, sweepSteps } from "./lib/cadence.mjs";
import { countPasses } from "./lib/passes.mjs";
import { compareDetector, publicDetectorsAllowed } from "./lib/public.mjs";
import { cpuTotals, parseStat, readProcStats, runProcesses, splitTrace } from "./lib/server.mjs";
import { bootstrapMedian, estimateTokens, median, paired, schedule } from "./lib/stats.mjs";
import { TASKS, parseTabs, pickTasks, refOf } from "./lib/tasks.mjs";

test("median handles odd, even, empty and non-finite input", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.ok(Number.isNaN(median([])));
  assert.equal(median([1, Number.NaN, 3]), 2);
});

test("schedule keeps A and B alternating across round boundaries", () => {
  const plan = schedule(["t1", "t2"], ["A", "B"], 3);
  assert.deepEqual(
    plan.map((p) => `${p.round}${p.task}${p.config}`),
    ["0t1A", "0t1B", "0t2A", "0t2B", "1t1A", "1t1B", "1t2A", "1t2B", "2t1A", "2t1B", "2t2A", "2t2B"],
  );
  assert.equal(schedule(["t"], ["A"], 2).length, 2);
  assert.equal(
    schedule(["t"], ["A", "B"])
      .map((x) => x.config)
      .join(""),
    "AB".repeat(15),
  );
  assert.equal(schedule(["t"], ["A"]).length, 3);
});

test("paired compares runs of the same round and counts which side was lower", () => {
  const p = paired([
    { a: 100, b: 80 },
    { a: 120, b: 90 },
    { a: 110, b: 115 },
  ]);
  assert.equal(p.n, 3);
  assert.equal(p.a, 110);
  assert.equal(p.delta, -20);
  assert.equal(p.lower, 2);
  assert.equal(p.higher, 1);
  assert.equal(p.interval, undefined, "no interval under five pairs");
});

test("the bootstrap interval is reproducible with a seed and brackets the median", () => {
  const diffs = [-30, -25, -20, -22, -28, -18, -35];
  const one = bootstrapMedian(diffs, { seed: 7 });
  assert.deepEqual(one, bootstrapMedian(diffs, { seed: 7 }));
  assert.ok(one[0] <= median(diffs) && median(diffs) <= one[1]);
});

test("tokens are estimated at four bytes each", () => {
  assert.equal(estimateTokens(0), 0);
  assert.equal(estimateTokens(401), 101);
});

test("built-in configurations are valid and resolvable", () => {
  for (const c of BUILTIN) assert.deepEqual(configProblems(c), [], c.name);
  const known = knownConfigs();
  assert.equal(resolveConfig("settle-100", known).identity.settle, "100ms");
  assert.throws(() => resolveConfig("nope", known), /unknown configuration "nope" \(known: default/);
});

test("a configurations file adds entries, replaces built-ins and resolves bin next to it", () => {
  const dir = mkdtempSync(join(tmpdir(), "turno-eval-test-"));
  try {
    const file = join(dir, "configs.json");
    writeFileSync(
      file,
      JSON.stringify({
        configs: [
          { name: "main", bin: "main/dist/bin/mcp.js" },
          { name: "default", args: ["--max-tabs", "2"] },
        ],
      }),
    );
    const known = knownConfigs(readConfigsFile(file));
    assert.equal(known.get("main").bin, join(dir, "main/dist/bin/mcp.js"));
    assert.deepEqual(known.get("default").args, ["--max-tabs", "2"]);
    writeFileSync(file, JSON.stringify([{ name: "Bad Name", extra: 1 }]));
    assert.throws(() => readConfigsFile(file), /kebab-case, like settle-100; unknown key "extra"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SNAPSHOT = `- generic [active] [ref=e1]:
  - heading "Create your account" [level=1] [ref=e2]
  - textbox "Email" [ref=e5]
  - radio "Email" [ref=e9]
  - button "Create account" [ref=e12] [cursor=pointer]
  - iframe [ref=e20]:
    - button "Pay now" [ref=f2e3]`;

test("refOf finds a ref by role and exact name, including inside frames", () => {
  assert.equal(refOf(SNAPSHOT, "textbox", "Email"), "e5");
  assert.equal(refOf(SNAPSHOT, "radio", "Email"), "e9");
  assert.equal(refOf(SNAPSHOT, "button", "Create account"), "e12");
  assert.equal(refOf(SNAPSHOT, "button", "Pay now"), "f2e3");
  assert.throws(() => refOf(SNAPSHOT, "button", "Create"), /no button "Create"/);
});

test("parseTabs reads browser_tabs output", () => {
  const tabs = parseTabs(
    "### Result\n- 0: (current) [Main](http://127.0.0.1:1/)\n- 1: [Report 1](http://127.0.0.1:1/r/1)",
  );
  assert.deepEqual(tabs, [
    { index: 0, current: true, title: "Main", url: "http://127.0.0.1:1/" },
    { index: 1, current: false, title: "Report 1", url: "http://127.0.0.1:1/r/1" },
  ]);
});

test("pickTasks keeps the suite's order and refuses unknown ids", () => {
  assert.deepEqual(
    pickTasks(["frames", "form"]).map((t) => t.id),
    ["form", "frames"],
  );
  assert.ok(pickTasks([], { smoke: true }).every((t) => t.smoke));
  assert.equal(pickTasks([]).length, TASKS.length);
  assert.throws(() => pickTasks(["nope"]), /unknown task "nope"/);
});

test("runProcesses picks the server, its descendants and processes that name the HOME", () => {
  const ps = [
    "  10     1  1000 node server.js",
    "  11    10  2000 chrome --user-data-dir=/tmp/h/profile",
    "  12    11   500 chrome helper",
    "  13     1   300 chrome --user-data-dir=/tmp/h/profile --type=crashpad",
    "  14     1  9999 unrelated",
  ].join("\n");
  assert.deepEqual(
    runProcesses(ps, 10, "/tmp/h")
      .map((p) => p.pid)
      .sort(),
    [10, 11, 12, 13],
  );
  assert.deepEqual(
    runProcesses(ps, -1, "/tmp/h").map((p) => p.pid),
    [11, 13],
  );
});

test("public detector pages need the opt-in variable", () => {
  assert.equal(publicDetectorsAllowed({}), false);
  assert.equal(publicDetectorsAllowed({ TURNO_BENCH_PUBLIC_DETECTORS: "true" }), false);
  assert.equal(publicDetectorsAllowed({ TURNO_BENCH_PUBLIC_DETECTORS: "1" }), true);
});

test("detector results are compared with plain Chrome by failed test name and network fingerprint", () => {
  const ref = { failed: ["headless"], score: { failed: 1 } };
  assert.equal(compareDetector("rebrowser", { failed: [], score: { failed: 0 } }, ref).status, "pass");
  const worse = compareDetector("rebrowser", { failed: ["storagePartitioning"] }, ref);
  assert.equal(worse.status, "warn");
  assert.match(worse.note, /storagePartitioning/);
  const tls = { score: { ja4: "t13d", akamai: "52d8" } };
  assert.equal(compareDetector("tls", tls, tls).status, "pass");
  assert.equal(compareDetector("tls", { score: { ja4: "t13x", akamai: "52d8" } }, tls).status, "fail");
  assert.equal(compareDetector("tls", tls, { error: "offline" }), undefined);
});

test("a task's identity keys sit under the configuration's, and the slow task turns the last-click guard off", () => {
  const slow = TASKS.find((t) => t.id === "slow");
  assert.deepEqual(slow.identity, { lastClick: false });
  const plain = { name: "default", description: "d" };
  assert.deepEqual(taskConfig(plain, slow), {
    ...plain,
    identity: { lastClick: false },
    optionalIdentity: ["lastClick"],
  });
  // A configuration that sets the key itself keeps its value, and the key is not optional then.
  const own = { name: "guard", description: "d", identity: { lastClick: true, settle: "0" } };
  assert.deepEqual(taskConfig(own, slow), { ...own, identity: { lastClick: true, settle: "0" }, optionalIdentity: [] });
  const form = TASKS.find((t) => t.id === "form");
  assert.equal(taskConfig(plain, form), plain);
});

test("the redraw task retries on the ref the not-found error lists, else on a new snapshot", async () => {
  const redraw = TASKS.find((t) => t.id === "redraw");
  const snap = `- textbox "Coupon" [ref=e5]\n- button "Apply coupon" [ref=e6]\n- button "Save cart" [ref=e7]`;
  const runWith = async (error) => {
    const calls = [];
    const agent = {
      async must(tool, args = {}) {
        calls.push([tool, args.target ?? args.text ?? args.url ?? ""]);
        return tool === "browser_snapshot" ? (calls.length > 2 ? '- button "Save changes" [ref=e40]' : snap) : "";
      },
      async call(tool, args = {}) {
        calls.push([tool, args.target]);
        return { error: true, text: error };
      },
    };
    await redraw.run({ agent, site: { url: "http://127.0.0.1:1" } });
    return calls.slice(5).map(([tool, target]) => `${tool} ${target}`);
  };
  const gone = "### Error\nRef e7 not found in the current page snapshot. Try capturing new snapshot.";
  const listed = `${gone}\n### Nearest on the page\n- button "Save changes" [ref=e31]: same role, name 53% alike`;
  assert.deepEqual(await runWith(listed), ["browser_click e7", "browser_click e31", "browser_wait_for Cart saved"]);
  assert.deepEqual(await runWith(gone), [
    "browser_click e7",
    "browser_snapshot ",
    "browser_click e40",
    "browser_wait_for Cart saved",
  ]);
});

test("an optional identity key a build does not know is dropped; any other unknown key is not", () => {
  const identity = { lastClick: false, settle: "0" };
  assert.deepEqual(withoutOptional(identity, ["lastClick"], 'identity.json: unknown key "lastClick"'), { settle: "0" });
  assert.equal(withoutOptional(identity, ["lastClick"], 'identity.json: unknown key "settle"'), undefined);
  assert.equal(withoutOptional(identity, [], 'identity.json: unknown key "lastClick"'), undefined);
  assert.equal(withoutOptional(identity, ["lastClick"], "engine must be chrome"), undefined);
});

test("the gate fails on 2 runs fewer at once, on 1 fewer only if its re-run drops again, a total above its limit, and a vault value, an errored call or no scan in B", () => {
  const cell = (ok, wallMs, runs = 3) => ({
    ok,
    runs,
    wallMs,
    calls: 5,
    tokens: 400,
    observationTokens: 90,
    peakMiB: 1600,
  });
  const clicks = { browser_click: { medianMs: 100, calls: 9 } };
  const report = (okB, wallB, results = []) => ({
    rounds: 3,
    configs: [{ name: "npm" }, { name: "build" }],
    results,
    summary: {
      cells: { form: { npm: cell(3, 1000), build: cell(okB, wallB) } },
      paired: {
        all: Object.fromEntries(
          Object.keys(LIMITS).map((m) => [
            m,
            { n: 3, a: 1000, b: m === "wallMs" ? wallB : 1000, delta: m === "wallMs" ? wallB - 1000 : 0 },
          ]),
        ),
      },
      configs: { npm: { perTool: clicks }, build: { perTool: clicks } },
    },
  });
  const rerun = (okB) => ({
    results: [],
    summary: { cells: { form: { npm: cell(5, 0, 5), build: cell(okB, 0, 5) } } },
  });
  const side = { signedIn: true, calls: 9, errors: 0, files: 0, tooBigToScan: [] };
  const scan = (copies, errors = 0) => ({
    results: [
      { ...side, config: "npm", toolOutput: 2 },
      { ...side, config: "build", toolOutput: copies, errors },
    ],
  });
  assert.equal(gate(report(3, 1090), scan(0)).ok, true);
  assert.match(gate(report(1, 1000), scan(0)).failures.join(), /form: 1\/3 runs passed, 3\/3 on npm$/);
  assert.deepEqual(rerunTasks(report(2, 1000)), ["form"]);
  assert.match(gate(report(2, 1000), scan(0)).failures.join(), /form: 2\/3 runs passed, 3\/3 on npm, and no re-run/);
  const passed = gate(report(2, 1000), scan(0), rerun(5));
  assert.equal(passed.ok, true);
  assert.match(passed.markdown, /re-run alone 5\/5 · 5\/5: did not reproduce/);
  assert.match(gate(report(2, 1000), scan(0), rerun(4)).failures.join(), /re-run alone 5\/5 · 4\/5: reproduced/);
  assert.equal(gate(report(3, 1100), scan(0)).ok, true);
  assert.match(gate(report(3, 1101), scan(0)).failures.join(), /wallMs: \+10.10%, limit \+10.00%/);
  const errored = report(2, 1000, [{ task: "form", config: "build", status: "error" }]);
  assert.deepEqual(rerunTasks(errored), []);
  assert.match(gate(errored, scan(0)).failures.join(), /and no re-run \(a run errored\)/);
  assert.match(gate(report(3, 1000), scan(1)).failures.join(), /copies in tool results 1,/);
  assert.match(gate(report(3, 1000), scan(0, 1)).failures.join(), /errored calls 1,/);
  const bigFile = { results: [scan(0).results[0], { ...scan(0).results[1], tooBigToScan: ["big.log"] }] };
  assert.match(gate(report(3, 1000), bigFile).markdown, /\| build \| yes \| 9 \| 0 \| 0 \| 0 \| 1 \|/);
  const noB = gate(report(3, 1000), { results: [scan(0).results[0], { config: "build", error: "Error: boom" }] });
  assert.match(noB.failures.join(), /secrets of build: Error: boom/);
  assert.match(noB.markdown, /\| build \| did not run: Error: boom \| - \| - \| - \| - \| - \|/);
  assert.doesNotMatch(noB.markdown, /undefined/);
  assert.match(gate(report(3, 1000), { results: [scan(0).results[0]] }).failures.join(), /secrets of build: no result/);
});

test("the gate fails a tool whose per-call median is 15% and 20 ms slower, and ignores tools with fewer than 5 calls", () => {
  const cell = { ok: 3, runs: 3, wallMs: 1000, calls: 5, tokens: 400, observationTokens: 90, peakMiB: 1600 };
  const tool = (medianMs, calls = 10) => ({ medianMs, calls });
  const report = (a, b) => ({
    rounds: 3,
    configs: [{ name: "npm" }, { name: "build" }],
    results: [],
    summary: {
      cells: { form: { npm: cell, build: cell } },
      paired: {
        all: Object.fromEntries(Object.keys(LIMITS).map((m) => [m, { n: 3, a: 1000, b: 1000, delta: 0 }])),
      },
      configs: { npm: { perTool: a }, build: { perTool: b } },
    },
  });
  const scan = {
    results: ["npm", "build"].map((config) => ({
      config,
      signedIn: true,
      calls: 9,
      errors: 0,
      toolOutput: 0,
      files: 0,
      tooBigToScan: [],
    })),
  };
  const failures = (a, b) => gate(report(a, b), scan).failures.join("\n");
  // Slower by more than 15% and by more than 20 ms: fails, and says which tool.
  assert.match(
    failures({ browser_click: tool(100) }, { browser_click: tool(121) }),
    /browser_click: median call 121 ms against 100 ms \(\+21\.00%, \+21 ms\), limit \+15\.00% and \+20 ms/,
  );
  // Exactly at a limit passes; a call under either limit passes.
  assert.equal(failures({ browser_click: tool(100) }, { browser_click: tool(120) }), "");
  assert.equal(failures({ browser_click: tool(200) }, { browser_click: tool(230) }), "");
  assert.equal(failures({ browser_snapshot: tool(50) }, { browser_snapshot: tool(65) }), "");
  assert.equal(failures({ browser_navigate: tool(400) }, { browser_navigate: tool(450) }), "");
  // A faster tool passes, and so does a tool B has not got.
  assert.equal(failures({ browser_click: tool(100), browser_tabs: tool(30) }, { browser_click: tool(60) }), "");
  // Fewer than 5 calls in either arm is too few to tell from noise.
  assert.equal(failures({ browser_tabs: tool(30, 4) }, { browser_tabs: tool(239, 10) }), "");
  assert.equal(failures({ browser_tabs: tool(30, 10) }, { browser_tabs: tool(239, 4) }), "");
  assert.match(
    failures({ browser_tabs: tool(30, 5) }, { browser_tabs: tool(239, 5) }),
    /browser_tabs: median call 239 ms/,
  );
  // A report without per-tool medians (eval.mjs always writes them) fails instead of passing unchecked.
  assert.match(
    gate({ ...report({}, {}), summary: { ...report({}, {}).summary, configs: undefined } }, scan).failures.join("\n"),
    /per-tool medians: the report has none for npm\nper-tool medians: the report has none for build/,
  );
  // Empty medians for a side that made calls fail too, and so does an entry that is not a number.
  assert.match(
    failures({}, {}),
    /per-tool medians: none for npm, which made 5 calls\nper-tool medians: none for build/,
  );
  assert.match(
    failures({ browser_click: tool(100) }, { browser_click: { medianMs: Number.NaN, calls: 10 } }),
    /per-tool medians: browser_click of build is not a number of calls and a median/,
  );
  assert.match(
    failures({ browser_click: { medianMs: 100 } }, { browser_click: tool(100) }),
    /per-tool medians: browser_click of npm is not a number of calls and a median/,
  );
});

test("splitTrace takes the CPU section out of a measured result and keeps the timing", () => {
  const res = {
    content: [
      { type: "text", text: "### Result\nok" },
      {
        type: "text",
        text: "### CPU\n- the tab: script 12 ms, layout 3 ms, style 1 ms\n- long tasks: none\n- its renderer process, every tab in it: main thread busy 40 ms, JS heap +0.1 MB",
      },
    ],
    _meta: { timing: { guard: 0.4, action: 20.1, resultTokens: 9 } },
  };
  const out = splitTrace(res);
  assert.deepEqual(out.result.content, [{ type: "text", text: "### Result\nok" }]);
  assert.deepEqual(out.timing, { guard: 0.4, action: 20.1, resultTokens: 9 });
  assert.deepEqual(out.cpu, { scriptMs: 12, layoutMs: 3, styleMs: 1, busyMs: 40 });
  // Not measured: the result as it came, no timing.
  const plain = { content: [{ type: "text", text: "### Result\nok" }] };
  assert.deepEqual(splitTrace(plain), { result: plain });
  // A CPU section that says it measured nothing leaves no numbers.
  const unmeasured = splitTrace({
    content: [{ type: "text", text: "### CPU\n- not measured: the page did not answer" }],
    _meta: { timing: { action: 1 } },
  });
  assert.equal(unmeasured.cpu, undefined);
  assert.equal(unmeasured.cpuMissing, "the page did not answer");
  assert.deepEqual(unmeasured.result.content, []);
  // The section joined to the text before it is still found and taken out.
  const joined = splitTrace({
    content: [
      {
        type: "text",
        text: "### Result\nok\n### CPU\n- the tab: script 2 ms, layout 1 ms, style 0 ms\n- its renderer process, every tab in it: main thread busy 9 ms, JS heap +0.0 MB",
      },
    ],
    _meta: { timing: { action: 1 } },
  });
  assert.deepEqual(joined.cpu, { scriptMs: 2, layoutMs: 1, styleMs: 0, busyMs: 9 });
  assert.deepEqual(joined.result.content, [{ type: "text", text: "### Result\nok" }]);
  // A page's own "### CPU" text before the server's section stays in the result.
  const page = "### Result\n### CPU\n- the tab: script 99 ms, layout 0 ms, style 0 ms";
  const two = splitTrace({
    content: [
      { type: "text", text: page },
      { type: "text", text: "### CPU\n- the tab: script 2 ms, layout 0 ms, style 0 ms\n- long tasks: none" },
    ],
    _meta: { timing: { action: 1 } },
  });
  assert.equal(two.cpu.scriptMs, 2);
  assert.deepEqual(two.result.content, [{ type: "text", text: page }]);
  // A measured result with no section at all says so.
  assert.equal(
    splitTrace({ content: [{ type: "text", text: "ok" }], _meta: { timing: { action: 1 } } }).cpuMissing,
    "no CPU section",
  );
});

test("parseStat reads pid, ppid and CPU ticks after the last parenthesis of the command", () => {
  // Fields after ")": state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime ...
  const line = "4242 (a (b) c) S 7 4242 4242 0 -1 4194304 10 0 0 0 120 30 500 25 20 0 9 0 100 0 0";
  assert.deepEqual(parseStat(line), { pid: 4242, ppid: 7, utime: 120, stime: 30, cutime: 500, cstime: 25 });
  assert.equal(parseStat("garbage"), undefined);
});

test("cpuTotals counts a process that ends between two readings once, through its parent", () => {
  const row = (pid, ppid, utime, stime = 0, cutime = 0, cstime = 0) => ({ pid, ppid, utime, stime, cutime, cstime });
  // Server 10, Chrome 20 below it, a renderer 21 with 500 ticks; an unrelated process 99.
  const before = cpuTotals([row(10, 1, 100, 10), row(20, 10, 50), row(21, 20, 500), row(99, 1, 7000)], 10);
  assert.deepEqual(before, { server: 110, browser: 550, tree: "10:0,20:0,21:0" });
  // The renderer used 20 more ticks, then ended and Chrome reaped it: 520 now in Chrome's cutime.
  const after = cpuTotals([row(10, 1, 103, 10), row(20, 10, 55, 0, 520), row(99, 1, 9000)], 10);
  assert.deepEqual(after, { server: 113, browser: 575, tree: "10:0,20:520" });
  // The reap changed the tree, so a reading that compares two passes can tell one pass missed it.
  assert.notEqual(after.tree, before.tree);
  assert.equal(after.browser - before.browser, 25);
  // The server's own reaped children are the browser's; another process found by HOME counts too.
  const extra = cpuTotals([row(10, 1, 5, 0, 40, 2), row(30, 1, 8)], 10, [30, 10]);
  assert.deepEqual([extra.server, extra.browser], [5, 50]);
  // No server, no reading.
  assert.equal(cpuTotals([row(20, 10, 50)], 10), undefined);
});

test("readProcStats reads this process on Linux and nothing elsewhere", () => {
  const rows = readProcStats();
  if (process.platform !== "linux") {
    assert.equal(rows, undefined);
    return;
  }
  const me = rows.find((r) => r.pid === process.pid);
  assert.ok(me && me.ppid > 0 && me.utime + me.stime >= 0);
});

test("cadenceOf reads the spacing, rate and coalesced samples of pointer moves inside bursts", () => {
  const mv = (t, coalesced, type = "pointermove") => ({ type, t, trusted: true, coalesced });
  const events = [
    mv(0, 1),
    mv(16, 2),
    mv(32, 3),
    mv(32, undefined, "pointerrawupdate"),
    { type: "mousemove", t: 32, trusted: true },
    // A second movement after a pause; the gap between the bursts is not a spacing.
    mv(500, 0),
    mv(508, 1),
    { type: "pointermove", t: 516, trusted: false, coalesced: 5 },
  ];
  const c = cadenceOf(events);
  assert.equal(c.moves, 5);
  assert.equal(c.bursts, 2);
  assert.equal(c.rawUpdates, 1);
  assert.equal(c.mouseMoves, 1);
  assert.deepEqual(c.interval, { n: 3, p10: 8, median: 16, p90: 16 });
  assert.equal(c.perSecond, 63);
  assert.deepEqual(c.coalesced, { none: 1, one: 2, many: 2, mean: 1.4 });
  assert.ok(Number.isNaN(cadenceOf([]).perSecond));
  assert.equal(quantile([3, 1, 2], 0.5), 2);
});

test("sweepSteps splits a sweep's events at its marker moves, and leaves out a step whose marker is missing", () => {
  const e = (type, t, x = 100, y = 640) => ({ type, t, trusted: true, x, y });
  const mark = (t, n) => [
    e("pointerrawupdate", t, 2, 2 + n),
    e("pointermove", t, 2, 2 + n),
    e("mousemove", t, 2, 2 + n),
  ];
  const events = [
    ...mark(0, 0),
    e("pointermove", 110),
    e("pointerrawupdate", 111),
    // A long pause inside a step does not split it.
    e("pointermove", 400),
    ...mark(900, 1),
    e("pointermove", 1010),
    ...mark(1500, 2),
  ];
  const { steps, closed } = sweepSteps(events, 2);
  assert.equal(closed, true);
  assert.deepEqual(
    steps.map((s) => s.map((x) => x.t)),
    [[110, 111, 400], [1010]],
  );
  // The closing marker never came: the last step has no end, and the sweep is not closed.
  const open = sweepSteps(events.slice(0, -3), 2);
  assert.equal(open.closed, false);
  assert.equal(open.steps[1], undefined);
  assert.equal(open.steps[0].length, 3);
});

test("cadenceOf takes the median spacing of an even count as the mean of the middle two", () => {
  const mv = (t) => ({ type: "pointermove", t, trusted: true, coalesced: 1 });
  const c = cadenceOf([mv(0), mv(8), mv(24)]);
  assert.equal(c.interval.median, 12);
  assert.equal(c.perSecond, 83);
});

test("countPasses counts one walk per search of a large string, nested calls and matchAll once", () => {
  const big = `${"a".repeat(1000)}<b>${"c".repeat(1000)}`;
  const small = "abc";
  const counter = countPasses(1000);
  try {
    big.lastIndexOf(">");
    // matchAll walks through exec when its iterator is read: one walk, counted there.
    [...big.matchAll(/<b>/g)];
    // replace with a regular expression runs exec inside: one walk, counted as replace.
    big.replace(/c+/, "x");
    small.indexOf("b");
    // A search from a position inside the string is local: the next ">" after a match.
    big.indexOf(">", 1000);
    // A position at the end the search starts from is still a walk from that end.
    big.indexOf(">", 0);
    big.lastIndexOf("<", big.length);
    JSON.parse(JSON.stringify(big));
  } finally {
    const passes = counter.stop();
    assert.deepEqual(passes, { total: 6, lastIndexOf: 2, regexp: 1, replace: 1, indexOf: 1, "JSON.parse": 1 });
  }
  // The methods are put back.
  assert.equal(String.prototype.lastIndexOf.name, "lastIndexOf");
});
