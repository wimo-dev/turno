# Versions and releases

turno follows semantic versioning per package (`turno-cli`, `turno-browser`, `turno-core`,
`turno-fonts`), published to npm from CI with provenance, so every tarball links to the workflow
run that published it and the commit of the push that started that run. The tarball itself is
packed from the version commit (the commit that set its version, which its `name@version` git
tag points at): the same commit, or an older one when a later push's run released it. What users
can check is in [SECURITY.md](../SECURITY.md#releases-and-how-to-verify-them).

## Version policy

- **0.x for now.** While the version starts with 0, a minor release (0.3 to 0.4) may break a
  command, a flag or a config key; patches never do. Every deprecation warns at run time for at
  least one minor release before it goes away, and old command names stay as aliases.
- **1.0** comes when the command tree, the config format (`config.toml`, `mcp.toml`) and the
  agent adapter interface are stable. From then on, breaking changes need a major version.
- **Node**: every line that is LTS (active or maintenance) when a release ships. Today that is
  22, 24 and 26; `engines` says `>=22.11` (the floor of Changesets 3). CI on every push to main
  tests all three on Linux. macOS tests all three on the version pull request, every night on main
  and when ci is run by hand (the `macos` job), not on every push. Windows is in beta: it runs only
  in the nightly, for information, and no pull request, push, version pull request or release waits
  for it. It tests Node 22 and 24 (the `windows` job), and a run of ci by hand on main runs it as
  well. The browser suite, most of a check's time, runs in parts that take about as long, each on
  a runner of its own (`packages/browser/test/helpers/shard-sequencer.ts`): on main, two per Linux
  line; in the `windows` job, two per line; in the `macos` job a third per line, so
  each browser test runs once on macOS while the other checks run on every line; on a pull
  request, six across the three Linux lines (a merge group runs the same six). A pull request also
  runs the full check on macOS, on Node 24 only, when it changes a path that behaves differently
  there (`scripts/macos-scope.mjs` lists them, each with its reason) or carries the `macos` label.
  The scoped check splits the browser suite into four parts and runs the other checks in part `1/4`.
  That check is not required: the ruleset does not list it, so a red macOS check does not stop a
  merge, and a change outside the list (a dependency bump among them) is first tested on macOS
  by the nightly after it merges. No gate waits for macOS; the release smoke runs there too (below). A
  Node line leaves the matrix, and `engines`, in the first minor release after its end of life.
  GitHub may delay or drop a scheduled run, so the daily flake quarantine warning workflow also
  watches the nightly (`scripts/macos-watchdog.mjs`): when no ci run on main started by the schedule
  or by hand ran the macOS jobs in the last 26 hours, it runs ci on main by hand on the runner
  `MACOS_RUNNER` names, then opens an issue titled "The nightly macOS run did not run", or comments
  on the open one. Close the issue once a nightly runs again.

## The self-hosted Mac (MACOS_RUNNER)

ci.yml's macOS jobs (`check-macos` and `macos`) run on GitHub's `macos-15-intel` unless the
repository variable `MACOS_RUNNER` is `air` (in any case, as GitHub compares strings). Then their
runner expression sends to the self-hosted Mac, labeled `turno-macos-air`, only this repository's
own events that run macOS: a merge group, the nightly, a run by hand, and a pull request from a
branch of this repository that Dependabot did not open. Every other event, a fork's or
Dependabot's pull request included, gets `macos-15-intel` from it. Unset, or any other value, means
GitHub's. A run by hand (`gh workflow run ci.yml --ref refs/heads/main -f macos_runner=air`) takes its
`macos_runner` input, `github` by default, instead of the variable, for that run only; no other
event reads the input. The other workflows' macOS jobs (install, bench, standalone) keep GitHub's
runners. The scoped parts use names like `check (macos-latest, node 24, scoped, 1/4)` on either
runner.

The nightly runs main, which only a merge changes. A run by hand runs a branch of this repository,
which only someone with write access can push: the same trust as a pull request from a branch of
this repository. A merge group reaches the Mac only when a maintainer queues the change, and no
merge queue is on. A fork's pull request is another matter. The expression does not keep a fork's
pull request off the Mac: that run uses its own copy of the workflow files, so it can name the
label itself, and so can a reusable workflow (`uses:`) that runs on this repository's runners. Two
things gate it: the repository's approval rule for runs from forks (approval for all external
contributors; the release's approve job starts only the version pull request's own runs, see
below), and the self-hosted runner's job-started hook, which refuses any job whose
repository or head repository is not `wimo-dev/turno-browser`, reusable workflows included. The hook ships
with the runner's setup, not with this repository. A fork can name the label whether or not
`MACOS_RUNNER` is set, so the exposure starts when a runner with that label serves this
repository: do not register a self-hosted runner labeled `turno-macos-air` for this repository
until its job-started hook is live, and keep `MACOS_RUNNER` unset until then too.

One runner takes a run's macOS jobs one after another: the nightly's three parts, or the four
scoped parts of a pull request's check, so a pull request's scoped check takes four parts' time
there. While the Mac is offline its jobs wait in the queue, up to 24 hours before GitHub cancels
them (no release waits for them); unsetting the variable does not move jobs already queued: cancel
them and run them again.

## The self-hosted Linux runner

The reserved `turno-linux-gate` pool follows `LINUX_GATE_ROUTE` for `ci passed`, `macos scope`,
`macos commit` and `macos passed`. Browser shards, `turno-input` and `pull request rules` follow
`LINUX_RUNNER_ROUTE` on `turno-linux-self-hosted`. Each pool takes this repository's pushes to main
and same-repository pull requests other than Dependabot's when its route is `self-hosted`.
Both fall back to `ubuntu-latest` for other events or route values. GitHub compares the value
without case, so `Self-Hosted` routes as `self-hosted` does. Each run or rerun reads the current
routes when it is created. Jobs already queued keep their assigned route. Check names do not
change. The `build` job always uses GitHub's runners. A fork's run uses its own workflow files, so
the host's job-started guard refuses it, and the host's firewall blocks egress there. The first
turno-input on the runner installs the pinned Rust toolchain.

Two writers keep `LINUX_RUNNER_ROUTE`. Each compares with the variable's live value and writes only when it
differs. The box sets `self-hosted` only when it can take a job now: `ready`, or `busy` with a free
slot. A watcher, a user service on a separate machine, sets `hosted` when the heartbeat is over 180
seconds old, or the box is `stopping`, loaded (no free slot), `stuck` or `draining`. As it runs
apart from the box, new runs go hosted even when the box is gone entirely. If the watcher's machine
is down when the box goes away, nothing writes `hosted`: hold the route (below). The heartbeat is
the repository variable `LINUX_RUNNER_HEARTBEAT`, `{"ts", "state", "free", "slots"}`, which the box
rewrites every minute, with `ts` as `YYYY-MM-DDTHH:MM:SSZ`.

The gate pool publishes `gate_slots`, `gate_free`, `gate_busy` and `gate_state` in the same heartbeat.
Its state can be `ready`, `busy` or `down` independently of the shared pool. The devbox sets
`LINUX_GATE_ROUTE` to `self-hosted` when the gate pool can take a job and `hosted` otherwise. It
preserves an operator's `hosted-hold`. If a gate job has waited 60 seconds without a healthy gate
runner, the pool holds its `down` state for 300 seconds. The external watcher that guards
`LINUX_RUNNER_ROUTE` also sets `LINUX_GATE_ROUTE` to `hosted` if the box is stopped or unreadable,
the heartbeat is missing, unreadable or older than 180 seconds, the box reports `draining` or
`stopping`, or the gate state is anything other than `ready` or `busy`. The watcher leaves
`hosted-hold` in place and only writes `hosted` to the gate route.

To keep the jobs on GitHub's runners, hold the route:

```sh
gh variable set LINUX_RUNNER_ROUTE --repo wimo-dev/turno-browser --body hosted-hold
gh variable set LINUX_GATE_ROUTE --repo wimo-dev/turno-browser --body hosted-hold
```

Neither writer overwrites the hold. They compare it without case and ignore surrounding spaces;
set it in lowercase, as above. Only the hold keeps the box from claiming `self-hosted`: the box
replaces any other value, and recreates a deleted variable, as `self-hosted` as soon as it can take
a job (the writers read the variable at most once a minute), so a `hosted` set by hand does not
stick. The route sends any value other than `self-hosted` to `ubuntu-latest`. To release the hold,
set `hosted`: the box claims `self-hosted` as soon as it can take a job. Do not delete the variable
to hold it: the box recreates it, and until then `vars` would read an organization variable of the
same name, if there is one. A hold moves no run already created; see below for those.

A run created while a route said `self-hosted` keeps its queued jobs on that label. The sweep can
cancel a run once a job has waited 15 minutes. For the shared pool it acts after a heartbeat over
780 seconds old or a state of `stuck`, `draining` or `stopping`. For the gate pool it acts on a
down, missing or stale gate heartbeat, even while the shared pool is healthy. Gate health expires
after 180 seconds, matching the external watcher's threshold. A fresh gate state of `ready` or
`busy` prevents cancellation even when the gate route still says `hosted`.
On a later sweep it reruns an eligible cancelled pull request run once, while it is the newest of
its branch, or a main push run while it is main's tip or a release waits on it. A sweep can recover
a normal retry and allows one extra attempt beyond the normal retry limit. While the gate pool
is down, the sweep waits for the external watcher to set the gate route to `hosted` before
rerunning. If the pool is healthy again by the next sweep, it can take a rerun. An unreadable
heartbeat, including an unknown main state while the timestamp is 780 seconds old or less, or a
timestamp over 60 seconds ahead, prevents shared pool cancellations and fails the sweep after any
gate recovery. A `release --wait` on a commit whose run the sweep cancels fails at once. To
recover the release while the box is down, first hold any route that still says `self-hosted`,
then rerun that ci run (`gh run rerun <id>`) and the release's failed jobs. Check where the rerun's jobs landed:

```sh
gh api repos/wimo-dev/turno-browser/actions/runs/<id>/jobs --jq '.jobs[]|[.name,(.labels|join(","))]'
```

Release the holds (set `hosted`) once the pools are back. If the shared pool comes back before the
next sweep, rerun its cancelled runs by hand. Shared-pool cancellations are eligible for one
hour. A held gate cancellation can be recovered while the run remains inside the one-day query
window and still meets the retry limits. After the first hour, a cancelled pull request run also
needs its commit to remain the head of an open pull request. To turn the runner off for good,
hold the routes and stop the box and the watcher.

The watcher on the separate machine starts the sweep when a job has waited on the label for more
than 15 minutes, the sweep's own threshold, so its first dispatch can cancel, or the window's next
one, 10 minutes later (a sweep cancels nothing while the heartbeat is 780 seconds old or less and
its state is not `stuck`, `draining` or `stopping`). That dispatch opens a 60-minute follow-up
window, counted from the dispatch. Inside it the watcher starts the sweep every 10 minutes, even
when nothing waits, so a later sweep can rerun what an earlier one cancelled. Any dispatch made while a job of any age waits on the label
restarts the window. The watcher starts at most one sweep every 10 minutes in all, for a waiting job
and for the window together. Outside a window, with nothing waiting, the watcher starts nothing: the
box stops when idle, so starting a sweep whenever it is not up would start about 150 empty sweeps a
day. GitHub's `*/10` cron is the second path, which GitHub may delay or drop under load. By hand, on
main (a dispatch on another branch does not sweep):

```sh
gh workflow run ci-retry.yml --repo wimo-dev/turno-browser
```

A sweep on main cancels the one before it, whether the schedule or a dispatch started each.

## Required checks

The ruleset on `main` requires two checks of `ci`: `build` (REUSE lint, install, build and the
static checks: typecheck, Biome, knip and guards, about a minute) and `pull request rules` (the title, checked by the commit hook's rules, attribution
included, the changeset and the dependency review). `build` always runs on the hosted Linux
runner (`ubuntu-latest`), never on the self-hosted route, so a stopped box never holds a merge. The other jobs (the browser suite on
every Linux line, turno-input, the scoped macOS check, short bench) still run on a pull request
and report, but none is required: a red one is read, not a wall. Pushes to main still run the
full Linux suite, and macOS runs every night.

## The nightly

The nightly (`ci.yml` on its schedule, `41 6 * * *` in UTC) runs the full suite on main: the
Linux browser suite in full on every Node line and turno-input, as a push does, and the macOS
jobs. It blocks nothing: no merge and no release waits for it. When it fails, `main-watch.yml`
opens an issue labeled `backlog`, titled "The nightly full suite failed", with the failed jobs,
their failing tests and the run's link, or comments on the open one. Failed Windows jobs (those
named `browser on windows (...)`) go apart, to an issue labeled `backlog` and `windows`, titled
"The nightly Windows run failed", which says it is lowest priority: Windows support is in beta.
A run with failures on both sides reports to both issues. main-watch creates either label when
the repository does not have it. A failed push run or run by hand on main still comments on the
tracking issue. Close a backlog issue once its jobs pass again.

## Every change

A change a user would notice gets a changeset in the same pull request:

```sh
pnpm changeset          # pick the packages, the bump (patch, minor, major) and write a summary
```

- **patch**: fixes, no new behavior.
- **minor**: new commands, flags or config keys; old names keep working. In 0.x, also breaking
  changes, with a changeset that says what to do.
- **major**: after 1.0, anything a user must act on: a removed command or key, a changed file
  layout. The changeset says what to do, and `turno upgrade --finish` migrates what it can.

CI fails a pull request that touches `packages/*/src` without a changeset, unless it carries
the `no-changeset` label. The title of the pull request must follow Conventional Commits,
because pull requests are squash-merged and the title becomes the commit.

## A release

Releases come from CI, never from a laptop. `.github/workflows/release.yml` runs on every push
to `main`, in these jobs:

1. **version**: with pending changesets, Changesets opens or updates the pull request
   "chore(release): version packages", which bumps versions, writes each `CHANGELOG.md` and
   (through `scripts/sync-server-json.mjs`) the version in `packages/browser/server.json`.
   It cannot publish. The workflow token pushes its branch, so its runs wait on the approval rule
   for outside contributors (conclusion `action_required`, no environment). The
   **approve the version pull request's runs** job, right after version, approves them through
   `POST /actions/runs/{id}/approve` (`scripts/approve-version-runs.mjs`), and only a run that
   matches all three: head repository `wimo-dev/turno-browser`, head branch `changeset-release/main`, and
   `github-actions[bot]` as actor and as the actor that triggered it. A branch name alone never
   counts, since a fork can name its branch the same: such a run keeps waiting for a person, as
   every other fork run does. A push's workflows do not show at once, so the job keeps reading the
   head's runs until one of the version pull request's showed and a minute passed with no new run
   (5 minutes at most; none of its runs by then fails the job). It has `actions: write` only for that, installs nothing and
   runs no project code. Its runs include the short bench
   (`short-bench.yml`, about 10 minutes; also by hand from the Actions tab), which is not a
   required check but still reports: the 11-task
   evaluation suite and a secrets scan on local pages, this build paired against the
   turno-browser on npm. It fails when a run of either side errors, a task passes 2 or more
   runs fewer, the scan finds a vault value or cannot look everywhere it should, a total
   goes over a limit of `bench/browser/gate.mjs`, or the median call of a tool that both sides
   called at least 5 times is more than 15% and 20 ms slower in this build. A task that passes
   exactly 1 run fewer runs again alone for 5 paired rounds, and fails if it drops a run again
   or the re-run is missing (there is none when a run of the first pass errored, which fails
   already). It writes the tables, and the first drop with its re-run, to the job summary.

   A change that adds tokens on purpose (a fuller snapshot, a longer tool description) can go
   over the +1% limit on tokens or observation tokens: the 0.17.0 `tabs` change, which shows
   the page's change after the last click, added 2.7% to observation tokens. Read the
   per-task table. If the extra tokens are in the tasks the change touched and nothing else
   moved, merge the version pull request anyway and say in it which change accounts for the
   difference. The next version is then measured against the new baseline on npm.
   **native** (after that pull request is merged, when the release has the native packages,
   which changesets versions with turno-browser): builds turno-input for Linux x64 and arm64, each
   on a GitHub runner of its architecture (`ubuntu-24.04`, `ubuntu-24.04-arm`), from the commit
   `release-commit.mjs` finds, as a static musl binary (no shared library, so no glibc floor). It
   fails when the binary links a shared library or is over 20 MB, and uploads each binary with
   its sha256, its crate licenses and the commit. No `id-token` and no secrets. The build job
   checks that commit, and `scripts/native-dist.mjs stage` checks each digest, before it copies
   the binaries into `packages/browser-native-linux-*`, and it does the same for the captcha
   addon, `turno-native.node`, which the native job builds on the same runner and loads once
   there; the job prints the addon's glibc floor and stops when it is above 2.35, the ceiling the
   release promises. CI runs the release's own steps: its `native captcha core (linux)` job on
   x64, and the `native captcha addon (linux arm64)` lane on `ubuntu-24.04-arm`, the runner the
   release uses for arm64. A pull request runs both when the captcha core, its twins or ci.yml
   change; main and the nightly always run them. It loads on glibc 2.35 or newer, and a distribution whose glibc is older
   than 2.35, or a musl one such as Alpine, falls back to the TypeScript planners. turno-browser's prepack then records
   their versions and digests in its `dist/native.json`, and `release-plan.mjs` stops when a
   packed native package has no executable binary or turno-browser's record disagrees with the
   native tarballs of the same plan. turno-browser accepts a binary only when its package has its
   version and the bytes have the recorded digest (`packages/browser/src/native.ts`);
   `turno browser doctor` reports it on Linux. The smoke on Linux x64 checks that npm installed
   the native package with turno-browser, that it checks out, and that the installed addon loads
   through the tools' own loader, taking nothing but the package's copy.
2. **build** (after that pull request is merged): `scripts/release-commit.mjs` finds, for each
   public package whose version is not on npm yet, the last commit that changed the `version`
   field of its `package.json` (the version commit), and the job checks out that commit. So a
   release run started by any later push packs the version commit's tree, never what was merged
   after it, and other pull requests can merge while a release waits. When those packages had
   their versions set by different commits, the job stops and names each package with its
   commit: version them again in one version pull request. Then, on that tree,
   `pnpm check:static` (types, lint and the repository checks; the test suites run in `ci`, and no
   job here waits for them), `pnpm pack:check`, and `scripts/release-plan.mjs` packs every public
   package whose version is not on npm yet and writes a CycloneDX SBOM per package; the job
   checks that these are the packages release-commit.mjs found. Before the tarballs go up as a
   workflow artifact, `scripts/ci-green.mjs` waits, for up to 240 minutes, until the `build` job of
   the `ci` run of the push of the version commit has passed in that run's current attempt. Only
   that job: the test suites, macOS and Windows are not waited for (the suites run on the push,
   macOS and Windows every night), and nothing else of the run decides. Every squash merge is a push of its own, so the version commit
   has its own `ci` run; a commit that reached main in one push with later commits (as a merge
   queue group would push them) has none, and the job fails at once. A `build` that ran and failed
   fails this job at once: rerun it, and once it passes, use "Re-run failed jobs" on the release
   run (a ci run older than 30 days can no longer be rerun: then the way out is a new version pull
   request). The one exception is a `build` GitHub gave no runner (it cancels a job it could not
   place after 15 minutes to an hour when runners run short): once the run ends, `ci-retry.yml`
   runs it again when that is the run's only failure, up to three attempts in all, and this job
   keeps waiting, as long as each new attempt starts within 45 minutes of the one before. This job
   has no `id-token` and no secrets. It writes the version commit, the packages and a link to that
   commit's `ci` run to the run's summary page.

   When the version commit's own release run never builds (a newer push replaces it while it is
   pending, and every push after it carries changesets, so their runs skip this job), nothing is
   released and its versions wait. Re-run that commit's release run ("Re-run all jobs" on it,
   within 30 days): on the version commit no changeset is pending, so it builds and releases it.
   Otherwise the next version pull request must bump every package still waiting, or the build
   stops with "different commits".

   release-commit.mjs reads one path's history and does not follow a package folder that moved.
   So when the version of a package not on npm was set before its folder moved (the commit that
   moved it kept the name and version it had at the old path), the build stops and names that
   commit. To get past it, change the package's version in a commit after the move (a version
   pull request does). A commit that moves a folder and changes its version is that package's
   version commit, and a new package added while another is removed is not a move.
3. **smoke**: the only test before npm, on the tarballs the build job uploaded, which are the
   files that go to npm. `release-plan.mjs` records each tarball's sha256 in `plan.json` when it
   packs it, and stops when its folder holds a tarball the plan does not list; the build job
   outputs those names and digests. The smoke first checks that its copy of the artifact holds
   exactly those tarballs, each once and with that digest, one per package
   (`The tarballs are the ones the build job packed`; publish runs the same step on its copy). It
   checks out the version commit for its scripts and fixtures only (no workspace install, no
   build), and npm installs every package of `plan.json`, plus turno-browser at the version
   commit's version, into a clean prefix with an empty cache, through a local registry that
   serves those tarballs and forwards the rest to the package registry
   (`scripts/local-registry.mjs`, which refuses two tarballs of one package). Then
   `scripts/release-smoke.mjs` runs the installed turno-browser in a throwaway HOME against
   the bench's fixture pages (`bench/browser/lib/fixtures.mjs`), served by the job on 127.0.0.1:
   the CLI and the MCP server start, then navigate, snapshot, read, type, click, and
   `browser_login` with an invented credential from a vault kept in files through a secret helper
   (`TURNO_SECRET_STORE=command:`), never a Keychain. Publish needs this job, so a failure
   publishes nothing.

   The same smoke runs on `macos-latest` in parallel (`smoke (macos-latest)`), but publish does
   not need that job: a job can stay queued for up to an hour when no macOS runner is free, and
   a job's timeout counts only once it starts. Publish needs `smoke on macOS, or no runner`
   instead, a gate on the hosted Linux runner (`scripts/ci-green.mjs smoke-macos`) that reads the
   macOS job of the same run. The gate fails when that job failed or timed out, which only its
   install or its start can do: its last step (navigate to login) is `continue-on-error` there,
   so a failure of it shows on the run but holds nothing. The gate passes when the job passed,
   when it is still queued 30 minutes after it was created, or when it was cancelled before a
   runner took it; its summary says which. A pass on a missing runner is not final: the job can
   start later, while the Linux smoke runs or the approval waits. So publish reads the macOS job
   again before it attests anything (`The macOS smoke did not fail since its gate`), and once
   more right before each `npm publish`: passed, cancelled before a runner took it, or still
   queued 30 minutes after it was created (the gate's limit), it goes on and the job is only
   reported; running, or queued for less than 30 minutes, it waits for the job (every 30
   seconds, up to 25 minutes); failed, timed out or cancelled once started, it stops. What is
   left is a macOS job that starts in the seconds between that last read and `npm publish`, or
   after: its failure comes after the version is on npm, and is handled as a broken release:
   revert the change and ship a patch, since a version on npm is never replaced.
4. **publish**: in the protected `npm` environment, downloads the tarballs, attests them
   (`actions/attest-build-provenance`) and runs `npm publish <tarball> --provenance` for each,
   dependencies first: `release-plan.mjs` lists a package after the workspace packages it
   depends on, dev dependencies included (turno-core before turno-browser, and turno-browser
   before turno-cli, which drives it through its published API), and the job stops at
   the first failure, so a dependent is never published without its dependency. It does not
   check out the repository, install anything or use a cache, so no project or dependency code
   runs where the publish token lives. The provenance and the build attestation are signed with
   this run's token, so they name the push that started this run, not the version commit when a
   later push released it. Before anything else it checks again that the `ci` run the build job
   named is the push of the version commit to main and that the `build` job of its current
   attempt passed, then reads the macOS smoke again (above), then checks its copy of the
   tarballs against the build job's digests, and publishes each by that file name, reading the
   macOS smoke once more right before each one. Before each tarball it asks npm for that version
   (`npm view <name>@<version> version`) and skips a version npm already has, with a warning in the
   log, so a rerun after a partial publish publishes only the rest. Only E404 means npm does not
   have it; any other failure of `npm view`, or an answer other than the version, stops the job
   there. Right after a publish `npm view` can answer E404 for some minutes, so an `npm publish`
   refused with `You cannot publish over the previously published versions` (the registry's E403,
   or npm's own check, which prints no code) is skipped the same way; any other publish failure
   stops the job. The log and the run's summary list what it published and what it skipped.
5. **tag**: creates the `name@version` git tags, on the version commit, and GitHub releases,
   with the SBOM attached.
   Each release's notes are its package's `CHANGELOG.md` section for that version, under a
   link to that package's release page on its product's site (or to that product's list of
   releases when the package has no page for that version; turno-core and turno-fonts never do,
   and link turno's list on turno-cli.wimo.dev).

### The release pages

Every version of turno-cli and of turno-browser gets a page on its product's site that tells
what is new and how to use it. Each product's pages live in the app of its site
(`PAGE_SITES` in `scripts/release-plan.mjs`):

| Product | File | Site |
|---|---|---|
| turno-cli | `apps/cli-site/content/releases/cli/<x-y-z>.mdx` | turno-cli.wimo.dev |
| turno-browser | `apps/docs/content/releases/browser/<x-y-z>.mdx` | turno.wimo.dev |

The file is named after the version with dashes (`browser/0-11-0.mdx`). That one file is the whole
change: the lists of releases, the feeds, the sidebar (newest first by semver) and the older and
newer links all read its frontmatter, and the build fails when a field is wrong or the file name
does not match the version:

```yaml
---
title: turno-browser 0.11.0
description: One plain sentence that names the main change.
product: browser            # "browser" | "cli"
version: 0.11.0             # x.y.z
date: 2026-11-28            # YYYY-MM-DD
with: ["turno-cli@0.6.2"]   # optional: other packages published in the same release, as git tags
---
```

The page shows the date, the package with its GitHub release and changelog, the packages in
`with` (linking their own page when they have one) and the older and newer versions by itself.

`pnpm version-packages` drafts the page of each product whose version it moves
(`scripts/release-pages.mjs`), so the "version packages" pull request carries it. The draft has
the frontmatter, with `date` set to the day the draft was made (UTC, or the time zone in
`TURNO_RELEASE_TZ`, never later than the UTC day) and `with` listing every other package the
release moves; a first paragraph; `## Upgrade` when the turno-cli page goes with a turno-browser
version or an entry says "Behavior change" or names a migration; and the CHANGELOG entries as
`## Changes` (minor and major) and `## Fixes` (patch), without "Updated dependencies" and with links
to the page's own site turned into site paths (links to the other product's site stay absolute,
and so does the link to the page of the other product released with it); and `## Links` with the
product's changelog. turno-cli moves by a patch for a feature too, so a turno-cli version with
only patch entries lists them under `## Changes`. A changeset that names both packages lands in
both CHANGELOGs; the draft lists it on the turno-browser page only, and the turno-cli page links
there. An existing page is never overwritten, and the changesets action redrafts the pages each
time it rebuilds the pull request, so edit them after the last changeset of the release is in.

Then polish the draft in that pull request, copying the shape of the newest page of that
product, except for `## Upgrade` (pages before the site split use `<Upgrade>` on both products;
follow item 2 instead):

1. A paragraph with the headline features in bold, each linked to the docs page that explains it.
   When the version only follows the other product, say so in one sentence and link its page.
2. `## Upgrade`, when there is something to run after upgrading; leave the section out when
   there is nothing.
   - On a turno-cli page it is an `<Upgrade>` block, which leads with `turno upgrade`; its
     children are the steps. Only this page says to update turno-cli and turno-browser together.
   - On a turno-browser page it is plain Markdown: first how to update turno-browser on its own
     (`npm install --global turno-browser`, or the tool that installed it), then that
     `turno upgrade` brings it too, then the steps. The draft writes this; keep the order.
3. `## Highlights`: one `<Highlight area="Gateway" title="..." href="/docs/..." more="...">` per
   headline feature, with two or three lines and a short code block (comments under about 30
   characters, so it fits beside the text). `area` is CLI, Gateway, Browser, Accounts or Docs.
4. The changes as short items, `- **The thing**: what changed.`, then `## Fixes`,
   `## Changed behavior` for anything that can break a script, and `## Links`. Move a sentence
   about turno-cli out of a shared entry onto the turno-cli page, and fix `date` when the
   release goes out on another day.

Browser highlights and changes go on the turno-browser page, the rest on the turno-cli page.
Merge the pages just before merging the version pull request, so both sites and the GitHub
releases go live together.

After the tags are pushed, give the new turno-browser page its "Who made" block: from a clone
with the full history and every tag (`git fetch --tags`, plus `--unshallow` if the clone is
shallow), run
`node apps/docs/scripts/contributors.mjs` and commit `apps/docs/lib/release-contributors.json`
and `apps/docs/public/contributors` (the copy of each person's GitHub picture, which the script
fetches; offline, the script keeps the copies from the last run) in a small pull request. Until
then the page simply has no such block. A new author needs a line in the script's `LOGINS` first.

The gate is the `npm` environment: the publish job waits until a required reviewer approves the
deployment on GitHub. Before npm the release tests only what the smoke jobs test; nothing waits
for the full suite. Approve it once the summary shows the version commit,
its `ci` run's `build` job green and the smoke passed (and says what macOS did). That commit and
the link to its run are on the release run's summary page; it is the run's own commit unless a
later push released it. The build job has already checked this by the API, and the publish job
checks again that the run is the version commit's push and that its `build` job still passed. The
approval stays a person's check of those runs. The trusted publishers allow `npm publish`, so an
approved run publishes directly (with provenance). Unticking "Allow npm publish" on npmjs.com
would make every version wait as a staged version for a second approval there, with 2FA.

After a `turno-browser` release, the `registry` job publishes its MCP Registry entry
(`registry.yml`), signed in with GitHub Actions OIDC, which the registry accepts for the
namespace `io.github.wimo-dev`. If that job failed, follow
[When a release stops partway](#when-a-release-stops-partway); the registry refuses a version it
already has. The interactive `mcp-publisher login github` and the token of `gh` do not work for
this namespace: the first cannot read organization roles, and the registry refuses the second.

After every `turno-cli` release, bump the Homebrew formula by hand; nothing does it
automatically, and `brew install turno` stays on the old version until it is done. In a clone
of `wimo-dev/homebrew-turno`, on a branch `turno-<version>`:

1. Download the tarball into an empty temporary folder:
   `curl -sSfLO "$(npm view turno-cli@<version> dist.tarball)"`. Check that its sha512 (base64)
   matches `npm view turno-cli@<version> dist.integrity`.
2. In `Formula/turno.rb`, set `url` to that tarball URL and `sha256` to
   `shasum -a 256 turno-cli-<version>.tgz`.
3. Open a pull request titled `turno <version>` and merge it once its `formula` workflow
   (audit, install and test on macOS and Linux) passes.

`pnpm pack:check` runs the tarball check locally. Prereleases: `pnpm changeset pre enter next`,
then releases go to the `next` dist-tag (`turno upgrade --channel next` follows them);
`pnpm changeset pre exit` ends it.

### When a release stops partway

Publish, tag and standalone read the run's `release` artifact, which is kept 7 days. After that a
rerun of a job that reads the old artifact fails. A rerun of all the run's jobs still works, since
its build uploads a new `release` artifact, and so do the dispatches below and a `--failed` rerun
of the registry job, which reads no artifact. Every rerun joins the `release-refs/heads/main`
concurrency group: it can wait behind a newer push's release run, and a newer pending run can
replace it, which shows it as cancelled.

**The rule.** Once publish has run, never rerun a single job among `build`, `smoke`,
`smoke-macos-gate` and `ci-gate` ("check and pack", "smoke (ubuntu-latest)", "smoke on macOS, or
no runner", "ci gate"), whether with `gh run rerun <run> --job <id>` or "Re-run this job". A job
rerun also reruns every job that needs it. For `smoke`, `smoke-macos-gate` and `ci-gate` that
is publish with the run's old artifact, and the tag job after it: publish waits for the approval,
attests again and skips each tarball npm already has, and tag then fails at the first tag that
exists. A rerun of `build` plans again against npm: after a full publish it finds nothing to do,
and after a partial one it packs only the missing packages, so the tag job tags only those. Use

```sh
gh run rerun <run> --failed --repo wimo-dev/turno-browser
```

which requeues the jobs that failed, were cancelled or timed out, and every job that needs them.
No job needs `smoke (macos-latest)`, so a macOS smoke that fails reruns alone. One that never got
a runner is not rerun in the release run: ci-retry runs it again in `release-smoke-macos.yml`
(below).

**The macOS smoke that got no runner.** A rerun stays in its run, and so in the
`release-refs/heads/main` group: a late macOS smoke rerun there would hold back the next release
while it waits for a macOS runner, and could replace a newer release run that waits in the group.
So when the only jobs GitHub gave no runner are the release run's `smoke (macos-latest)`, ci-retry
dispatches `release-smoke-macos.yml` instead, once per release run: the same smoke steps
(`scripts/release-smoke-guard.mjs` holds them equal), on that run's `release` artifact and on the
commit its tags point at, in a group of its own, `release-smoke-macos-<run>`. It publishes nothing
and holds no write token; publish already went on without it, and its run says whether the
published tarballs install and start on macOS. Its run is titled
`release smoke on macOS for run <run>`, and ci-retry reruns it, up to the third attempt, when it
gets no runner in turn, as it does a release run: at most two reruns, three attempts in all (the
`run_attempt < 3` condition of its `standalone-retry` job, and `MAX_ATTEMPTS` in the script). If
a late run got no runner and no retry came, rerun it by hand from Actions ("Re-run failed jobs"). A
failure there comes after the version is on npm, and is handled as a broken release: revert the
change and ship a patch. It is dispatched only for a run whose tag job tagged the release: a run
that stopped or was cancelled before it published has no tags, and ci-retry neither dispatches
the smoke nor reruns it there, and says why.

When a standalone job got no runner in the same attempt as the macOS smoke, ci-retry reruns the
failed jobs in the release run, as before, and the macOS smoke reruns there with them, inside the
`release-refs/heads/main` group. That rerun holds the group for the standalone job whatever
becomes of the smoke; the smoke can only make it hold longer, while it waits for its own macOS
runner. It never publishes twice: a rerun of failed jobs runs them and the jobs that need them,
and no job needs `smoke (macos-latest)`, so publish and tag are not run again.

To run the late smoke by hand, with the run id and the commit its `git tags and releases` job
tagged:

```sh
gh workflow run release-smoke-macos.yml --repo wimo-dev/turno-browser --ref main -f run-id=<run> -f sha=<commit>
```

1. **Some packages reached npm, not all.** Within the 7 days, rerun the failed jobs:
   `gh run rerun <run> --failed --repo wimo-dev/turno-browser`. Publish runs again with the same
   tarballs once the `npm` environment is approved again: it skips each version npm already has,
   publishes the rest, and its log and the run's summary say which were skipped and which were
   published. A failure of `npm view` other than E404 stops it, and the same rerun applies once
   npm answers. The tag job, which a failed publish skipped, then tags every package of the plan,
   and standalone and registry follow.

   Once the artifact is gone, rerun all the run's jobs instead
   (`gh run rerun <run> --repo wimo-dev/turno-browser`). The build job then plans only the
   packages still missing, and the tag job tags only those. Tag and release by hand each package
   the first attempt published (`npm view <name> versions` says which; the version commit is on
   the run's summary page):

   ```sh
   gh api repos/wimo-dev/turno-browser/git/refs -f "ref=refs/tags/<name>@<version>" -f "sha=<version commit>"
   gh release create "<name>@<version>" --repo wimo-dev/turno-browser --verify-tag \
     --title "<name> <version>" --notes-file "release/<name>-<version>.notes.md" \
     "release/<name>-<version>.cdx.json"
   ```

   Add `--prerelease` when the version has a prerelease part (`1.2.0-next.0`), whose dist-tag is
   not `latest`. When turno-browser was among them, dispatch standalone and registry (items 3
   and 4): the rerun skips both, so `--failed` does nothing for them.

   The rerun's build does not remake the notes and SBOM of a package npm already has, so write
   the two files that command reads, `release/<name>-<version>.notes.md` and
   `release/<name>-<version>.cdx.json`, from a checkout of the version commit after
   `pnpm install --frozen-lockfile`, on Linux x64 with the pnpm that `packageManager` in the root
   `package.json` names (corepack picks it), as the build job does. The notes, with
   `releaseNotes` from `scripts/release-plan.mjs`; `PAGE=yes` when the package has a release page
   for that version (turno-cli and turno-browser do, as [the release pages](#the-release-pages)
   say), anything else when it has none:

   ```sh
   mkdir -p release
   NAME=<name> FOLDER=<folder in packages/> VERSION=<version> PAGE=yes node --input-type=module -e '
   import { readFileSync, writeFileSync } from "node:fs";
   import { releaseNotes } from "./scripts/release-plan.mjs";
   const { NAME: name, FOLDER: folder, VERSION: version, PAGE: page } = process.env;
   const changelog = readFileSync(`packages/${folder}/CHANGELOG.md`, "utf8");
   writeFileSync(`release/${name}-${version}.notes.md`, releaseNotes({ changelog, name, version, hasPage: page === "yes" }));
   '
   ```

   Pass the values in the environment, not as arguments: to tell whether it was started as a
   script, `release-plan.mjs` resolves the first argument as a file path, and with `node -e`
   that argument is a value, so the import stops with ENOENT when no file has that name. The
   SBOM is what the build job runs in the package's folder:

   ```sh
   (cd packages/<folder> && pnpm sbom --filter . --sbom-format cyclonedx --sbom-type application --prod) > "release/<name>-<version>.cdx.json"
   ```

   `--filter .` makes the package the SBOM's subject: without it pnpm describes the whole
   workspace, with `turno-monorepo 0.0.0` as the root component.

   Its serial number and timestamp differ from the ones the original would have had; the
   components are the same when the lockfile is.
2. **Some tags exist, not all.** The tag job fails at the first ref that already exists, so no
   rerun finishes it. Create the missing tags and releases by hand as in item 1. The job creates
   each ref before its release, so a tag can exist without its release: for that package run only
   `gh release create`. Then dispatch standalone and registry (items 3 and 4), which a failed tag
   job skips.
3. **Standalone executables.** When a standalone job got no runner, ci-retry reruns it in the
   release run, up to the third attempt. It does so only when every failed job of the attempt is
   a standalone job or `smoke (macos-latest)` that never started; with any other failure in the
   run it skips. A `smoke (macos-latest)` cut alone is dispatched to `release-smoke-macos.yml`
   instead (above). For a real failure, or once the `release` artifact is gone, dispatch the
   workflow on the tag:

   ```sh
   gh workflow run standalone.yml --repo wimo-dev/turno-browser --ref turno-browser@<version> -f version=<version> -f dry-run=false
   ```

   `dry-run` defaults to `true`, which uploads nothing. A retry and a dispatch both upload to the
   same release with `--clobber`, and two builds differ byte for byte, so the archives and
   `SHA256SUMS` could come from different builds if both ran at once. A dispatch wins: once a
   standalone dispatch of the version the release run released exists, dry run or not, ci-retry
   no longer reruns that run's standalone jobs, and its log names the dispatch and where it stands
   (`queued`, `in_progress`, or `ended <conclusion>`):
   `run <run>: standalone run <id> (<url>, <state>), dispatched for turno-browser@<version>, wins: no rerun here`.
   A dispatch that ended in success uploaded unless it was a dry run; after any other end, or a
   dry run, dispatch again with `dry-run=false`.
   When it does rerun them, its log says `no standalone dispatch of turno-browser@<version>: this
   run uploads`. It finds the version as the turno-browser release published while the run's tag
   job ran, and skips, saying so, when that is not exactly one release. A dispatch made after a
   retry started is not checked, so before you dispatch, check that no automatic rerun is still
   running. Read the release run's attempt and when it ended:

   ```sh
   gh run view <run> --repo wimo-dev/turno-browser --json attempt,status,updatedAt
   gh run list --repo wimo-dev/turno-browser --workflow ci-retry.yml --event workflow_run --json databaseId,createdAt
   gh run view <ci-retry run> --repo wimo-dev/turno-browser --log | grep "run <run>:"
   ```

   The ci-retry run to read is the one created right after that attempt ended, whose job "retry
   standalone jobs that got no runner" ran; its log says `run <run>: running again ...` and which
   run uploads, or why it skipped. When it is running again, wait for the release run's
   standalone jobs to end, and dispatch only if they failed.
4. **MCP Registry entry.** When the registry job failed in the release run, rerun it there with
   `gh run rerun <run> --failed`: it reads `server.json` from the version commit, and a version
   the registry already has counts as published. `--failed` also requeues every other failed job
   of the run. When standalone also failed for real, dispatch standalone first (item 3) and let
   it end, so the release run's standalone jobs, which the rerun requeues too, upload after it and
   not beside it; or rerun the registry job alone, which no job needs:

   ```sh
   gh run view <run> --repo wimo-dev/turno-browser --json jobs --jq '.jobs[] | select(.name == "MCP Registry entry / publish to the MCP Registry") | .databaseId'
   gh run rerun <run> --repo wimo-dev/turno-browser --job <id>
   ```

   When it was skipped (items 1 and 2), dispatch it. A dispatch reads main's
   `packages/browser/server.json` instead. The version pull request sets that file when it bumps
   turno-browser, so main names the released version until a version pull request that bumps
   turno-browser merges; after that a dispatch works on the newer version: it publishes that
   one, fails while npm does not have it, or exits 0 on "already exists", and the released
   version stays out each time. So check the version first:

   ```sh
   gh api -H "Accept: application/vnd.github.raw" repos/wimo-dev/turno-browser/contents/packages/browser/server.json --jq .version
   gh workflow run registry.yml --repo wimo-dev/turno-browser --ref main
   ```

   When main already names a newer version, no dispatch can publish the older one: registry.yml
   runs a dispatch only from main, and main's `server.json` names the newer version. Do not
   dispatch; the older version stays out of the MCP Registry, and the release of the newer one
   publishes its entry.

## A new package

npmjs.com offers the trusted publisher settings only for a package that already exists, so the
first version of a new package (turno-core) is published by the owner, by hand, and
the workflow takes over from the second. Until that is done, a release that includes the new
package fails in the publish job at that package, before any package that depends on it.

For turno-core, when the "chore(release): version packages" pull request first bumps it (to
0.1.0), before merging that pull request:

1. From a clean checkout of the pull request branch (`changeset-release/main`), signed in with
   `npm login`:

   ```sh
   pnpm install --frozen-lockfile && pnpm build
   cd packages/core && pnpm publish --access public --no-git-checks --provenance=false
   ```

   turno-core has no dependencies, so there is no shrinkwrap to write. This first version has
   no provenance; every later one does.
2. On npmjs.com, package `turno-core`, Settings:
   - Trusted publisher: GitHub Actions, organization `wimo-dev`, repository `turno-browser`, workflow
     `release.yml`, environment `npm` (the same as the other packages), with "Allow npm publish"
     checked and "Allow npm dist-tag" off, as `turno-browser`'s working link is: the publish job's
     `--tag` does not need that permission, which is for `npm dist-tag add`, a command no workflow
     runs.
   - Publishing access: "Require two-factor authentication and disallow tokens".
   - While npm validates the new link it shows "Pending validation" next to it. Read the date that
     package's Trusted Publisher settings show (about two days from its creation when this was
     written): the link is only usable for a publish before that date, and the pull request's
     first release has to go out inside it. This is the path for a package npm does not have yet;
     the native packages below create their link on a placeholder already published.
3. Check that it worked: `npm view turno-core@0.1.0 version`.
4. Merge the pull request. The build job skips turno-core (already on npm) and the publish job
   publishes turno-browser and turno-cli, whose shrinkwraps lock turno-core at 0.1.0.

Releases after that need nothing by hand. The same steps apply to any other new package.

The native packages (`turno-browser-native-linux-x64` and `-arm64`) carry a binary only the
release workflow builds, so their first version on npm is a placeholder: `0.0.0`, with no binary,
published by hand only to create the package. Nothing installs it: turno-browser asks for its own
exact version, and refuses a package of another version anyway. Before merging the version pull
request that first bumps them, for each of the two, from an empty folder, signed in with
`npm login`:

```sh
name=turno-browser-native-linux-x64   # then turno-browser-native-linux-arm64
printf '{"name":"%s","version":"0.0.0","description":"Placeholder: the release workflow publishes the real versions.","license":"Apache-2.0","repository":{"type":"git","url":"git+https://github.com/wimo-dev/turno-browser.git","directory":"packages/%s"},"bugs":{"url":"https://github.com/wimo-dev/turno-browser/issues"}}\n' "$name" "${name#turno-}" > package.json
npm publish --access public --provenance=false
npm deprecate "$name@0.0.0" "placeholder; install turno-browser instead"
```

Then set the trusted publisher and publishing access as in step 2, and check with
`npm view <name> versions`.

The package's own `package.json` in `packages/` must name the same repository as turno-browser:
npm compares `repository.url` with the repository its provenance names and refuses the publish
when they differ (E422). `scripts/package-repository.test.mjs` fails when a public package names
another repository or issues page than turno-browser's, or a folder other than its own.

### The native packages share turno-browser's version

The `fixed` group in `.changeset/config.json` holds turno-browser and the two native packages, so
every release moves the three to the same version, and turno-browser asks for the native packages
of exactly its own version. The group took them in for the 0.31.0 version pull request, which
moved them from 0.28.1, the version their `package.json` had carried since they were added,
straight to 0.31.0. 0.31.0 was not published for any of the three, so the native packages'
first real version is 0.31.1. `npm view <name> versions` lists, for each of the two:

```text
0.0.0-stage   # npm's own placeholder for staged publishing
0.0.0         # the placeholder above
0.31.1
```

turno-browser was published as 0.28.2, 0.29.0 and 0.30.0 between 0.28.1 and 0.31.1, and none of
those asked for a native package. The native packages have no such versions and no CHANGELOG
entries for them: their CHANGELOG starts at 0.31.0, an entry for a version npm never had. This is
expected, not a lost release. A user who pins a native package pins turno-browser to the same
version: turno-browser installs the native package of its own version and refuses one of another.

## Supply chain

- Workflows: `permissions: {}` at the top and the minimum per job, every action pinned to a
  full commit SHA (Dependabot keeps them current), `persist-credentials: false`, no
  `pull_request_target`, no cache in the release workflow. `zizmor.yml` lints the workflows on
  every change to `.github/`; `scorecard.yml` runs the OpenSSF Scorecard weekly. Harden-Runner,
  by job:
  - Block mode, with an allow list each: the Linux jobs of `release.yml`, the jobs of
    `main-watch.yml` and `ci-retry.yml`, the macOS watchdog job of `flake-quarantine-warn.yml`, and
    the Linux smoke job and the upload job of `standalone.yml`. When one fails with a blocked
    connection, see "Egress allow lists" below.
  - Audit mode: the build job and the macOS and Windows smoke jobs of `standalone.yml` (GitHub's
    macOS and Windows runners support only audit mode), the Linux jobs of `ci.yml` other than its
    `check` gates while they run on GitHub's runners (on the self-hosted Linux runner the host's
    firewall blocks egress instead), and the Linux jobs of `install.yml`, `bench.yml`,
    `short-bench.yml`, `docs.yml`, `scorecard.yml` and `zizmor.yml`.
  - None: the macOS jobs of `ci.yml`, `install.yml`, `bench.yml` and `release.yml` (its macOS
    smoke), the job of `release-smoke-macos.yml` (the same smoke, later), the Windows job of
    `ci.yml`, and the three `check (ubuntu-latest, node N)` gates and the `macos passed` gate of
    `ci.yml`, which only test the browser or macos job's result and reach no host.
- Dependencies: pnpm waits three days before installing a newly published version
  (`minimumReleaseAge`), refuses a version that lost its provenance (`trustPolicy:
  no-downgrade`) and refuses an unsupported Node (`engineStrict`). Dependabot opens one grouped
  pull request a week per ecosystem, with a three-day cooldown. `scripts/licenses.mjs` fails on
  licenses outside the allow list; the dependency review action does the same for pull requests.
- Security fixes: the changeset names the GHSA and CVE (SECURITY.md, "Fixes and releases"),
  so the release notes list every vulnerability a release fixes.
- Commits: `pnpm hooks` installs a `commit-msg` hook that enforces Conventional Commits and
  rejects attribution trailers and the em dash.

## Egress allow lists

Each Linux job of `release.yml`, each job of `main-watch.yml` and `ci-retry.yml`, the macOS watchdog job of
`flake-quarantine-warn.yml`, and each Linux job of
`standalone.yml`, lists the hosts it may reach under `allowed-endpoints`. A host outside the list is blocked, and the step that needed it
fails (a timeout or `ECONNREFUSED`, often a pnpm `ERR_PNPM_META_FETCH_FAIL`). To check a run, open the "View security insights"
link that Harden-Runner prints in the job log: its Network events tab lists every connection,
blocked ones marked. To add a host, append `host:443` to that job's list in a pull request.
To go back to observing only, change that job's `egress-policy: block` to `audit`; the list can
stay. The allow lists only apply on `main`, so a change shows up on the first push after merge.

## Before the first publish

1. Done on 2026-11-16: the name (`turno`, trademark risk accepted by the owner), the GitHub
   repository `wimo-dev/turno` (since renamed `wimo-dev/turno-browser`), `repository`, `homepage` and `bugs` in each package.json,
   no `private` flag, changelogs for 0.1.0.
2. Repository settings: private vulnerability reporting, Discussions (with an "Español"
   category), secret scanning with push protection, the open pull request limit, the "require
   actions pinned to a SHA" policy, and branch protection on `main` (pull request, passing
   `ci`, no force push).
3. First publish, by the owner from a clean checkout (trusted publishing needs the packages to
   exist first):

   ```sh
   npm login
   pnpm install --frozen-lockfile && pnpm check && pnpm pack:check
   for p in fonts browser turno; do (cd packages/$p && pnpm publish --access public --no-git-checks --provenance=false); done
   ```

4. On npmjs.com, for each package: a trusted publisher pointing at `release.yml` and the `npm`
   environment, "require 2FA and disallow tokens", a passkey on the account, no tokens left.
   Create the `npm` environment in the repository settings, limited to `main`, with the owner
   as required reviewer. From then on every release goes through the workflow with provenance.
5. Name the backup administrator in `GOVERNANCE.md`.

## How users update

`turno upgrade` updates with the tool that installed turno (npm, pnpm, yarn, bun, volta) or
pulls and rebuilds a git checkout, then `turno upgrade --finish` rewrites the launchers,
updates turno-browser when its plain x.y.z version is lower than the one the new turno-cli was
published with (its `devDependencies` pin) and it sits in the global folder the same tool
reports, with npm, pnpm or yarn (else it prints the command, or says to update it with the
tool that installed it), and
shows the changelog since the previous version. When turno is already the newest, `turno
upgrade` compares turno-browser with the newest on the same channel and updates it by the same
rules. Until turno-browser publishes its API version, a turno-browser with a new API major must
ship with a turno-cli that speaks it, because `turno upgrade` now brings the newest turno-browser
by itself. `turno upgrade --check` only asks the registry. Interactive commands mention a new
version at most once a day. The check sends only the package name, and it is off in CI, outside
a terminal, with `update_check = false` in config.toml, or with any of `TURNO_NO_UPDATE_CHECK=1`,
`NO_UPDATE_NOTIFIER=1` or `DO_NOT_TRACK=1`.
