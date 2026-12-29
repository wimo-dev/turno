/**
 * Reports a failed ci or zizmor run on main: the run, the failed jobs, and the failing tests or
 * build steps by name only (`main-watch.yml`). A push's run or a run by hand: a comment on the tracking issue. The nightly
 * (the full suite, which blocks nothing): one open `backlog` issue, opened or commented on, and
 * the failed Windows jobs apart, on a `backlog` issue also labeled `windows` (see backlogReports).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { BUILD_JOB, WINDOWS_PART } from "./ci-green.mjs";

// After a test's name Vitest may say which attempts failed ("(initial run, 1st retry)", "(2 times
// in 1st repeat)"), and after a file that failed as a whole, the file's path in brackets.
const ORDINAL = String.raw`\d+(?:st|nd|rd|th)`;
const RUN = String.raw`(?:initial run|${ORDINAL} retry(?: of ${ORDINAL} repeat)?|${ORDINAL} repeat)`;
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

/** The steps of ci.yml's macos commit job that refuse a sha input. */
export const SHA_CHECKS = ["A full commit id", "On main"];

/**
 * The comment's first line. The nightly and a run by hand are the macOS and Windows runs: it says
 * so. A run by hand for a commit (named `ci macos for <sha>`) tested that commit, not main's head:
 * it names it. One whose sha input the macos commit job (only on a run by hand) refused, at one of
 * its two checks, ran no macOS or Windows: it says that instead.
 */
export function headline(run, jobs = []) {
  const refused = jobs.some(
    (job) =>
      job.name === "macos commit" &&
      job.steps?.some((step) => step.conclusion === "failure" && SHA_CHECKS.includes(step.name)),
  );
  if (refused)
    return `[CI run](${run.html_url}) (workflow_dispatch) ran no macOS or Windows: its sha input was refused, not a full commit id on main.`;
  const label = run.name === "zizmor" ? "zizmor" : "CI";
  const kind = run.event === "push" ? "" : ` (${run.event}, macOS and Windows)`;
  const tested = /^ci macos for ([0-9a-f]{40})$/.exec(run.display_title ?? "")?.[1];
  if (run.event === "workflow_dispatch" && tested)
    return `[CI run](${run.html_url})${kind} failed for \`${tested.slice(0, 7)}\`, run by hand on main.`;
  return `[${label} run](${run.html_url})${kind} failed on main at \`${run.head_sha.slice(0, 7)}\`.`;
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

function report(run) {
  const pages = JSON.parse(api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, ["--paginate", "--slurp"]));
  const jobs = pages.flatMap((page) => page.jobs);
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
    api(`issues/${issue}/comments`, ["--input", "-", "--silent"], JSON.stringify({ body: said.lines.join("\n") }));
  }
  for (const job of unread) console.error(`Cannot read the log of ${job}`);
  // The comment is posted all the same; the job still fails so that a missing log is seen.
  if (unread.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  report(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).workflow_run);
}
