/** Comments on the tracking issue when ci fails on main: the run, the failed jobs and their failing tests, by name only (`main-watch.yml`). */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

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
  const kind = run.event === "push" ? "" : ` (${run.event}, macOS and Windows)`;
  const tested = /^ci macos for ([0-9a-f]{40})$/.exec(run.display_title ?? "")?.[1];
  if (run.event === "workflow_dispatch" && tested)
    return `[CI run](${run.html_url})${kind} failed for \`${tested.slice(0, 7)}\`, run by hand on main.`;
  return `[CI run](${run.html_url})${kind} failed on main at \`${run.head_sha.slice(0, 7)}\`.`;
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

function report(run) {
  const issue = trackingIssue();
  const pages = JSON.parse(api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, ["--paginate", "--slurp"]));
  const jobs = pages.flatMap((page) => page.jobs);
  // Vitest colours its FAIL lines, and gh refuses to print escape codes unless told to.
  const { lines, unread } = comment(run, jobs, (id) => api(`actions/jobs/${id}/logs`, ["--allow-escape-sequences"]));
  for (const job of unread) console.error(`Cannot read the log of ${job}`);
  // The body goes on stdin: a long one would not fit in one command-line argument.
  api(`issues/${issue}/comments`, ["--input", "-", "--silent"], JSON.stringify({ body: lines.join("\n") }));
  // The comment is posted all the same; the job still fails so that a missing log is seen.
  if (unread.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  report(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).workflow_run);
}
