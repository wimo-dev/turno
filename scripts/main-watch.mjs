/**
 * Reports a failed ci or zizmor run on main: the run, the failed jobs, and the failing tests or
 * build steps by name only (`main-watch.yml`). A push's run or a run by hand: a comment on the tracking issue. The nightly
 * (the full suite, which blocks nothing): one open `backlog` issue, opened or commented on, and
 * the failed Windows jobs apart, on a `backlog` issue also labeled `windows` (see backlogReports).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { BUILD_JOB, WINDOWS_PART } from "./ci-green.mjs";
import { bisect, coverageLines, coverageMarker, coveredRuns, replacementRun } from "./main-bisect.mjs";

// After a test's name Vitest may say which attempts failed ("(initial run, 1st retry)", "(2 times
// in 1st repeat)"), and after a file that failed as a whole, the file's path in brackets.
const ORDINAL = String.raw`\d+(?:st|nd|rd|th)`;
const RUN = `(?:initial run|${ORDINAL} retry(?: of ${ORDINAL} repeat)?|${ORDINAL} repeat)`;
const ATTEMPT = String.raw`(?:\d+ times in ${RUN}|\d+ times|${RUN})`;
const FAIL_LINE = new RegExp(
  String.raw`^\s*FAIL\s+(\S+\.test\.[cm]?[jt]sx?)( > .+?)?(?: \(${ATTEMPT}(?:, ${ATTEMPT})*\))?(?: \[ \S+ \])?$`,
);

export function failedTests(log) {
  const names = new Set();
  const files = new Set();
  for (const line of stripVTControlCharacters(log).split(/\r?\n/)) {
    const text = line.replace(/^\d{4}-\S+Z /, "").replace(/^packages\/\S+ test: /, "");
    const match = FAIL_LINE.exec(text);
    if (match?.[2]) names.add(match[1] + match[2]);
    else if (match) files.add(match[1]);
  }
  // A file that failed as a whole (it did not load, or a hook threw) has no test to name.
  const named = new Set([...names].map((name) => name.slice(0, name.indexOf(" > "))));
  return [...names, ...[...files].filter((file) => !named.has(file))];
}

function api(path, args = [], input = undefined) {
  return execFileSync("gh", ["api", `repos/${process.env.GITHUB_REPOSITORY}/${path}`, ...args], {
    encoding: "utf8",
    input,
    maxBuffer: 100 * 1024 * 1024,
  });
}

/** At most this many test names per job, so one comment stays readable and under GitHub's limit. */
const PER_JOB = 20;

function trackingIssue() {
  const number = process.env.MAIN_WATCH_ISSUE;
  if (number && !/^[1-9]\d*$/.test(number)) throw new Error("MAIN_WATCH_ISSUE must be an issue number.");
  let issues;
  if (number) {
    try {
      issues = [JSON.parse(api(`issues/${number}`))];
    } catch (cause) {
      throw new Error(`Cannot read MAIN_WATCH_ISSUE #${number}. Check that it exists.`, { cause });
    }
  } else {
    issues = JSON.parse(api("issues?labels=main-red&state=open", ["--paginate", "--slurp"])).flat();
  }
  const open = issues.filter((issue) => !issue.pull_request && issue.state === "open");
  if (open.length !== 1) throw new Error("Set MAIN_WATCH_ISSUE to an open issue or label one open issue main-red.");
  return open[0].number;
}

/** The name of ci.yml's macos-commit job, which checks the sha input of a run by hand. */
export const COMMIT_JOB = "dispatched commit";

/** The steps of ci.yml's dispatched commit job that refuse a sha input. */
export const SHA_CHECKS = ["A full commit id", "On main"];

/**
 * The comment's first line. The nightly and a run by hand are the macOS and Windows runs: it says
 * so. A run by hand for a commit (named `ci macos for <sha>`) tested that commit, not main's head:
 * it names it. One whose sha input the dispatched commit job (only on a run by hand) refused, at one of
 * its two checks, ran no macOS or Windows: it says that instead.
 */
export function headline(run, jobs = []) {
  const linux = /^ci linux for ([0-9a-f]{40})(?: \([0-9a-f]{40}\))?$/.exec(run.display_title ?? "")?.[1];
  if (run.event === "workflow_dispatch" && linux)
    return `[CI run](${run.html_url}) (workflow_dispatch, Linux) failed for \`${linux.slice(0, 7)}\`.`;
  const refused = jobs.some(
    (job) =>
      job.name === COMMIT_JOB &&
      job.steps?.some((step) => step.conclusion === "failure" && SHA_CHECKS.includes(step.name)),
  );
  if (refused)
    return `[CI run](${run.html_url}) (workflow_dispatch) ran no macOS or Windows: its sha input was refused, not a full commit id on main.`;
  const label = run.name === "zizmor" || run.name === "install" ? run.name : "CI";
  const kind = run.event === "push" ? "" : ` (${run.event}, macOS and Windows)`;
  const status = run.conclusion === "cancelled" ? "was cancelled" : "failed";
  const tested = /^ci macos for ([0-9a-f]{40})$/.exec(run.display_title ?? "")?.[1];
  if (run.event === "workflow_dispatch" && tested)
    return `[CI run](${run.html_url})${kind} failed for \`${tested.slice(0, 7)}\`, run by hand on main.`;
  return `[${label} run](${run.html_url})${kind} ${status} on main at \`${run.head_sha.slice(0, 7)}\`.`;
}

/** The comment's lines for a run's jobs, and the jobs whose log `logOf(id)` could not read. */
export function comment(run, jobs, logOf) {
  const lines = [headline(run, jobs)];
  const unread = [];
  for (const { id, name, conclusion, steps } of jobs) {
    if (conclusion === "cancelled") {
      lines.push("", `- ${name}: cancelled${steps?.length ? "" : " (no logs)"}`);
    } else if (conclusion === "failure") {
      lines.push("", `- ${name}: failed`);
      if (!steps?.length) continue;
      if (name === BUILD_JOB) {
        const failed = steps.filter((step) => step.conclusion === "failure");
        if (failed.length) lines.push("", ...failed.map((step) => `        ${step.name}`));
        continue;
      }
      let tests;
      try {
        tests = failedTests(logOf(id));
      } catch (error) {
        unread.push(`${name}: ${error.message}`);
        lines.push("", "  its log could not be read");
        continue;
      }
      // Indented code keeps names literal, including mentions and links.
      const shown = tests.slice(0, PER_JOB).map((test) => `        ${test}`);
      if (tests.length > PER_JOB) shown.push(`        and ${tests.length - PER_JOB} more`);
      if (shown.length) lines.push("", ...shown);
    }
  }
  return { lines, unread };
}

// The conclusions comment() lists.
const FAILED = ["failure", "cancelled"];
/** The labels the nightly's issues carry, created when the repository does not have them. */
export const LABELS = {
  backlog: { color: "c5def5", description: "Not urgent: picked up when there is time" },
  windows: { color: "bfd4f2", description: "Windows, in beta" },
};

/**
 * The issues a failed nightly reports to, each with its failed jobs: the jobs other than Windows
 * on the `backlog` issue, the Windows parts on the `backlog` and `windows` one, which says it is
 * lowest priority. A side with no failed job is left out.
 */
export function backlogReports(jobs) {
  const failed = jobs.filter((job) => FAILED.includes(job.conclusion));
  const windows = failed.filter((job) => job.name.startsWith(WINDOWS_PART));
  const reports = [
    {
      title: "The nightly full suite failed",
      labels: ["backlog"],
      intro: "The nightly runs the full suite on main and blocks nothing. Each failed run adds a comment here.",
      jobs: failed.filter((job) => !windows.includes(job)),
    },
    {
      title: "The nightly Windows run failed",
      labels: ["backlog", "windows"],
      intro:
        "Windows support is in beta. Lowest priority: this issue only collects the nightly's Windows failures, and holds nothing back.",
      jobs: windows,
    },
  ];
  return reports.filter((report) => report.jobs.length);
}

/** The first line of a nightly report, in place of the tracking issue's headline. */
export const nightlyHeadline = (run) =>
  `[Nightly run](${run.html_url}) failed on main at \`${run.head_sha.slice(0, 7)}\`.`;

/** Creates each label the repository does not have; one that already exists is left as it is. */
function ensureLabels(names) {
  for (const name of names) {
    try {
      api("labels", ["--input", "-", "--silent"], JSON.stringify({ name, ...LABELS[name] }));
    } catch (error) {
      if (!/already_exists|HTTP 422/.test(`${error.message}${error.stderr ?? ""}`)) throw error;
    }
  }
}

/** Opens the report's issue, or comments on the open one with its title and labels. */
function postBacklog(report, body) {
  ensureLabels(report.labels);
  const query = `issues?labels=${report.labels.join(",")}&state=open&per_page=100`;
  const open = JSON.parse(api(query, ["--paginate", "--slurp"]))
    .flat()
    .filter((issue) => !issue.pull_request && issue.title === report.title)
    .sort((a, b) => a.number - b.number);
  if (open.length) {
    api(`issues/${open[0].number}/comments`, ["--input", "-", "--silent"], JSON.stringify({ body }));
    return;
  }
  const issue = { title: report.title, labels: report.labels, body: `${report.intro}\n\n${body}` };
  api("issues", ["--input", "-", "--silent"], JSON.stringify(issue));
}

function jobsOf(run) {
  const pages = JSON.parse(api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, ["--paginate", "--slurp"]));
  return pages.flatMap((page) => page.jobs);
}

function post(issue, body) {
  api(`issues/${issue}/comments`, ["--input", "-", "--silent"], JSON.stringify({ body }));
}

function report(run, extra = []) {
  const jobs = jobsOf(run);
  // Vitest colours its FAIL lines, and gh refuses to print escape codes unless told to.
  const logOf = (id) => api(`actions/jobs/${id}/logs`, ["--allow-escape-sequences"]);
  const unread = [];
  if (run.event === "schedule") {
    for (const target of backlogReports(jobs)) {
      const said = comment(run, target.jobs, logOf);
      said.lines[0] = nightlyHeadline(run);
      unread.push(...said.unread);
      postBacklog(target, said.lines.join("\n"));
    }
  } else {
    const issue = trackingIssue();
    const said = comment(run, jobs, logOf);
    unread.push(...said.unread);
    // The body goes on stdin: a long one would not fit in one command-line argument.
    post(issue, [...said.lines, ...extra].join("\n"));
  }
  for (const job of unread) console.error(`Cannot read the log of ${job}`);
  // The comment is posted all the same; the job still fails so that a missing log is seen.
  if (unread.length) process.exitCode = 1;
}

function ancestor(older, newer) {
  if (![older, newer].every((sha) => /^[0-9a-f]{40}$/.test(sha))) throw new Error("Expected two full commit ids.");
  const result = spawnSync("git", ["merge-base", "--is-ancestor", older, newer], { encoding: "utf8" });
  if (result.status === 0 || result.status === 1) return result.status === 0;
  console.error(`Cannot compare ${older} and ${newer}: ${result.error ?? result.stderr}`);
  process.exitCode = 1;
  return false;
}

function* pushRuns(run) {
  const query = `actions/workflows/${run.workflow_id}/runs?event=push&branch=main&per_page=100`;
  for (let page = 1; ; page++) {
    const { workflow_runs: runs } = JSON.parse(api(`${query}&page=${page}`));
    yield* runs.sort((a, b) => b.run_number - a.run_number);
    if (runs.length < 100) return;
  }
}

function watchPush(run) {
  if (run.conclusion === "success") {
    const covered = coveredRuns(run, pushRuns(run), jobsOf, ancestor);
    if (covered.length) {
      post(
        trackingIssue(),
        [
          coverageMarker(run, covered),
          `[${run.name} run](${run.html_url}) passed on main.`,
          ...coverageLines(run, covered),
        ].join("\n"),
      );
    }
    return;
  }
  if (run.conclusion === "cancelled") {
    const next = replacementRun(run, pushRuns(run), jobsOf, ancestor);
    if (next) {
      console.log(`${run.html_url} was superseded by ${next.html_url} before any step started.`);
      return;
    }
  }
  const covered = coveredRuns(run, pushRuns(run), jobsOf, ancestor);
  report(run, covered.length ? ["", coverageMarker(run, covered), ...coverageLines(run, covered)] : []);
  if (run.name === "ci" && process.env.GITHUB_OUTPUT && covered.length) {
    appendFileSync(process.env.GITHUB_OUTPUT, "bisect=true\n");
  }
}

function getRun(id) {
  return JSON.parse(api(`actions/runs/${id}`));
}

async function waitForRun(id) {
  for (;;) {
    const run = getRun(id);
    if (run.status === "completed") return run;
    await delay(30_000);
  }
}

const LINUX_RUNS =
  "actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=main&actor=github-actions%5Bbot%5D&per_page=100";

function linuxRuns(filter) {
  return JSON.parse(api(`${LINUX_RUNS}&${filter}`, ["--paginate", "--slurp"])).flatMap((page) => page.workflow_runs);
}

function dispatchLinux(sha, head) {
  const { workflow_run_id: id } = JSON.parse(
    api(
      "actions/workflows/ci.yml/dispatches",
      ["--input", "-"],
      JSON.stringify({ ref: "main", return_run_details: true, inputs: { linux_sha: sha, bisect_head: head } }),
    ),
  );
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("The Linux dispatch did not return a run id.");
  return id;
}

async function linuxCheck(id) {
  let run = await waitForRun(id);
  if (run.run_attempt !== 1) run = JSON.parse(api(`actions/runs/${id}/attempts/1`));
  const jobs = jobsOf(run);
  const linux = jobs.filter(
    ({ name }) => name === "build" || name === "turno-input (linux)" || name.startsWith("browser (ubuntu-latest,"),
  );
  const verdict =
    jobs.some(({ name, conclusion }) => name === COMMIT_JOB && conclusion === "success") &&
    linux.length === 8 &&
    linux.every(({ conclusion }) => ["success", "failure"].includes(conclusion)) &&
    ["success", "failure"].includes(run.conclusion)
      ? run.conclusion
      : "inconclusive";
  return { run, verdict };
}

async function bisectPush(run) {
  const current = getRun(run.id);
  if (
    current.status !== "completed" ||
    current.conclusion !== run.conclusion ||
    current.run_attempt !== run.run_attempt
  )
    return;
  if (replacementRun(run, pushRuns(run), jobsOf, ancestor)) return;
  const issue = trackingIssue();
  const head = run.head_sha;
  const marker = `<!-- main-watch bisect finished ${head} -->`;
  const comments = JSON.parse(api(`issues/${issue}/comments?per_page=100`, ["--paginate", "--slurp"])).flat();
  const records = comments.filter(({ user }) => user?.login === "github-actions[bot]").map(({ body }) => body ?? "");
  if (records.some((body) => body.startsWith(marker))) return;
  const saved = records
    .map((body) => new RegExp(`^<!-- main-watch bisect start ${head} ([0-9a-f ]+) -->`).exec(body)?.[1])
    .find(Boolean);
  const covered = saved
    ? saved.split(" ").map((head_sha) => ({ head_sha }))
    : coveredRuns(run, pushRuns(run), jobsOf, ancestor);
  if (!covered.length) return;
  const range = covered.map((item) => item.head_sha);
  if (!saved) {
    post(
      issue,
      [
        `<!-- main-watch bisect start ${head} ${range.join(" ")} -->`,
        `Starting the Linux bisect for [${head.slice(0, 7)}](${run.html_url}).`,
      ].join("\n"),
    );
  }

  const probes = new Map();
  for (const body of records) {
    const match = new RegExp(`^<!-- main-watch bisect probe ${head} ([0-9a-f]{40}) ([1-9][0-9]*) -->`).exec(body);
    if (match) probes.set(match[1], Number(match[2]));
  }

  // A previous watcher may have stopped while its dispatch was still running. Wait for it too.
  for (const status of ["requested", "waiting", "pending", "queued", "in_progress"]) {
    for (const active of linuxRuns(`status=${status}`)) {
      if (active.display_title?.startsWith("ci linux for ")) await waitForRun(active.id);
    }
  }
  const checks = [];
  const limit = Math.ceil(Math.log2(range.length + 1)) + 1;
  const result = await bisect(range, head, async (sha) => {
    let id = probes.get(sha);
    if (!id) {
      if (probes.size >= limit) throw new Error("The Linux bisect has used its dispatch budget.");
      // Recover a dispatch accepted just before the watcher stopped recording its response.
      if (saved) {
        const since = encodeURIComponent(`>=${run.created_at}`);
        id = linuxRuns(`created=${since}`).find((item) => item.display_title === `ci linux for ${sha} (${head})`)?.id;
      }
      id ??= dispatchLinux(sha, head);
      post(issue, `<!-- main-watch bisect probe ${head} ${sha} ${id} -->`);
      probes.set(sha, id);
    }
    const { run: probe, verdict } = await linuxCheck(id);
    checks.push(`- [${sha.slice(0, 7)}](${probe.html_url}) ${verdict}`);
    return verdict;
  });
  const intro = `Linux bisect for [${run.head_sha.slice(0, 7)}](${run.html_url})`;
  const lines = [marker, intro, ...checks];
  if (result.flake) {
    lines.push(
      coverageMarker(run, covered),
      "No commit reproduced the failure. The head passed on its one rerun.",
      "If a test caused the original failure, review it and record the confirmed flake in scripts/flake-quarantine.json under #665 through a pull request.",
      ...coverageLines({ ...run, conclusion: "success" }, covered),
    );
  } else if (result.firstRed) {
    lines.push(`First red commit from the bisect is ${result.firstRed.slice(0, 7)}.`);
  } else {
    lines.push(
      `The check at ${result.inconclusive.slice(0, 7)} was inconclusive. The covered range remains unverified.`,
    );
    process.exitCode = 1;
  }
  post(issue, lines.join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).workflow_run;
  if (process.argv[2] === "bisect") await bisectPush(run);
  else if (run.event === "push" && ["ci", "install"].includes(run.name)) watchPush(run);
  else report(run);
}
