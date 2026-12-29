import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bisect, coverageLines, coverageMarker, coveredRuns, replacementRun } from "./main-bisect.mjs";

const sha = (n) => n.toString(16).padStart(7, "0").padEnd(40, "0");
const push = (n, conclusion = "cancelled", fields = {}) => ({
  id: n,
  run_number: n,
  workflow_id: 8,
  head_branch: "main",
  head_repository: { full_name: "owner/repo" },
  event: "push",
  head_sha: sha(n),
  status: "completed",
  conclusion,
  ...fields,
});
const ancestry = (older, newer) => older < newer;
const jobs = ({ id }) => (id === 3 ? [{ steps: [{ started_at: "started" }] }] : []);

test("a superseded push requires a newer same-workflow main push, no steps started and strict ancestry", () => {
  const run = push(1);
  const newer = push(2, "success");
  for (const other of [
    push(2, "success", { event: "workflow_dispatch" }),
    push(2, "success", { head_branch: "other" }),
    push(2, "success", { workflow_id: 9 }),
    push(2, "success", { head_repository: { full_name: "other/repo" } }),
    push(2, "success", { head_sha: sha(0) }),
    push(2, "success", { head_sha: run.head_sha }),
    push(0, "success", { head_sha: sha(2) }),
  ])
    assert.equal(replacementRun(run, [other], jobs, ancestry), undefined);
  assert.equal(replacementRun(push(1, "failure"), [newer], jobs, ancestry), undefined);
  assert.equal(replacementRun(push(3), [push(4)], jobs, ancestry), undefined);
  assert.equal(replacementRun(push(2), [push(4)], () => [{ steps: [{ conclusion: "skipped" }] }], ancestry).id, 4);
  assert.equal(replacementRun(run, [newer], jobs, ancestry).id, 2);
});

test("coverage records each superseded sha, with a green head or an unverified red range", () => {
  const head = push(6, "success");
  const runs = [push(5), push(4), push(3, null, { status: "in_progress" }), push(2, "success"), push(1)];
  const skipped = coveredRuns(head, runs, jobs, ancestry);
  assert.deepEqual(
    skipped.map(({ id }) => id),
    [4, 5],
  );
  assert.deepEqual(coverageLines(head, skipped), [
    "- `0000004` covered by 0000006, green",
    "- `0000005` covered by 0000006, green",
  ]);
  assert.equal(coverageMarker(head, skipped), `<!-- main-watch coverage 8 ${head.head_sha} ${sha(4)} ${sha(5)} -->`);
  assert.deepEqual(coverageLines({ ...head, conclusion: "failure" }, skipped), [
    "- `0000004` unverified, awaiting bisect of 0000006",
    "- `0000005` unverified, awaiting bisect of 0000006",
  ]);
});

test("bisect finds the first red commit within the dispatch bound", async () => {
  for (let n = 2; n <= 70; n++) {
    for (let red = 0; red < n; red++) {
      const range = Array.from({ length: n }, (_, index) => index);
      let count = 0;
      const result = await bisect(range.slice(0, -1), range.at(-1), (commit) => {
        count++;
        return Promise.resolve(commit < red ? "success" : "failure");
      });
      assert.equal(result.firstRed, red);
      assert.ok(count <= Math.ceil(Math.log2(n)) + 1, `${n} commits, ${count} dispatches`);
    }
  }
});

test("bisect awaits each dispatch and reruns the head once when no backfill is red", async () => {
  let active = 0;
  const tested = [];
  const check = async (commit) => {
    assert.equal(++active, 1);
    tested.push(commit);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return "success";
  };
  const result = await bisect([1, 2, 3, 4], 5, check);
  assert.deepEqual(tested, [3, 4, 5]);
  assert.deepEqual(result, { flake: true });
  assert.deepEqual(await bisect([1], 2, async () => "cancelled"), { inconclusive: 1 });
  const workflow = readFileSync(new URL("../.github/workflows/main-watch.yml", import.meta.url), "utf8");
  assert.match(workflow, /group: main-watch-bisect\n {6}cancel-in-progress: false\n {6}queue: max/);
});
