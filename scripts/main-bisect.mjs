/** A newer run that can cover a cancelled push which never started a step. */
export function replacementRun(run, candidates, jobsOf, ancestor) {
  if (
    run.event !== "push" ||
    run.head_branch !== "main" ||
    run.conclusion !== "cancelled" ||
    !jobsOf(run).every((job) =>
      job.steps?.every((step) => !step.started_at && ["skipped", "cancelled"].includes(step.conclusion)),
    )
  )
    return;
  for (const candidate of candidates) {
    if (candidate.run_number <= run.run_number) break;
    if (sameMainPush(run, candidate) && precedes(run, candidate, ancestor)) return candidate;
  }
}

function sameMainPush(run, other) {
  return (
    other.workflow_id === run.workflow_id &&
    other.event === "push" &&
    other.head_branch === "main" &&
    other.head_repository?.full_name === run.head_repository?.full_name
  );
}

function precedes(older, newer, ancestor) {
  return older.head_sha !== newer.head_sha && ancestor(older.head_sha, newer.head_sha);
}

/** The consecutive superseded ancestors before this head, in commit order. */
export function coveredRuns(head, newestFirst, jobsOf, ancestor) {
  const covered = new Map();
  for (const run of newestFirst) {
    if (run.run_number >= head.run_number || !sameMainPush(head, run) || !precedes(run, head, ancestor)) continue;
    // An isolated version run may still be running when the shared group's head finishes.
    if (run.status !== "completed") continue;
    if (!replacementRun(run, [head], jobsOf, ancestor)) break;
    covered.set(run.head_sha, run);
  }
  return [...covered.values()].reverse();
}

export function coverageMarker(head, skipped) {
  return `<!-- main-watch coverage ${head.workflow_id} ${head.head_sha} ${skipped.map((run) => run.head_sha).join(" ")} -->`;
}

export function coverageLines(head, skipped) {
  const sha = head.head_sha.slice(0, 7);
  const pending = head.name === "install" ? `install did not pass at ${sha}` : `awaiting bisect of ${sha}`;
  const state = head.conclusion === "success" ? `covered by ${sha}, green` : `unverified, ${pending}`;
  return skipped.map(({ head_sha: commit }) => `- \`${commit.slice(0, 7)}\` ${state}`);
}

/**
 * The head already failed. Search the skipped commits between it and the last tested run.
 * Assuming a persistent failure, a green midpoint moves the lower bound up. If no midpoint
 * reproduces the failure, run the head itself once to distinguish a flake from a red head.
 */
export async function bisect(skipped, head, check) {
  let low = 0;
  let high = skipped.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const commit = skipped[middle];
    const result = await check(commit);
    if (result === "success") low = middle + 1;
    else if (result === "failure") high = middle;
    else return { inconclusive: commit };
  }
  if (low < skipped.length) return { firstRed: skipped[low] };
  const result = await check(head);
  if (result === "success") return { flake: true };
  if (result === "failure") return { firstRed: head };
  return { inconclusive: head };
}
