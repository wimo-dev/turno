import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { SMOKE_MACOS_JOB } from "./ci-green.mjs";

/**
 * Each step of the smoke, and each step that starts the local registry, may only carry the
 * condition or the continue-on-error the smoke has today, on the step that has it. Both conditions
 * hold on the Linux x64 runner of the smoke that publish needs, so no step of that smoke is skipped
 * there; and only the macOS run of the critical step may fail without failing the job. A step that
 * starts the registry by any means other than local-registry.mjs in its run is out of this check.
 */
const HARDEN = "step-security/harden-runner@";
const STEP_IF = new Map([["turno-input is installed and checks out", "runner.os == 'Linux' && runner.arch == 'X64'"]]);
const CRITICAL = "Navigate, snapshot, read, type, click and log in";
const MACOS_ONLY = "${{ runner.os == 'macOS' }}";

/**
 * The jobs publish waits on, and publish itself, in their exact shape: a job-level continue-on-error,
 * another runner, a matrix, another condition or other needs could let publish go ahead after a
 * failed Linux smoke, or a smoke on another platform.
 */
const BUILT = "needs.build.outputs.count != '0'";
const GATE_JOB = (runsOn) => ({ needs: "build", if: BUILT, "runs-on": runsOn });
const SHAPES = {
  smoke: GATE_JOB("ubuntu-latest"),
  "smoke-macos": GATE_JOB("macos-latest"),
  "smoke-macos-gate": GATE_JOB("ubuntu-latest"),
  "ci-gate": GATE_JOB("ubuntu-latest"),
  publish: { needs: ["build", "smoke", "smoke-macos-gate", "ci-gate"], if: BUILT, "runs-on": "ubuntu-latest" },
};
// The rest must be absent. A defaults shell, a container or an env could make a step do nothing and
// pass; a matrix, a reusable workflow (`uses`) or a continue-on-error could run the job elsewhere or
// let it fail. Services are held as part of the exact shape: none of these jobs has one.
const SHAPED = [
  "needs",
  "if",
  "runs-on",
  "continue-on-error",
  "strategy",
  "uses",
  "defaults",
  "container",
  "services",
  "env",
];
const INSTALL = "Install the tarballs with npm into a clean prefix";
const START = "The CLI and the MCP server start";
// The one step with an env: an env elsewhere (NODE_OPTIONS, BASH_ENV, npm_config_*) could make a step
// pass without running its check.
const VERIFY = "The tarballs are the ones the build job packed";
const VERIFY_ENV = { FILES: "${{ needs.build.outputs.files }}" };

/**
 * The steps that decide whether publish goes ahead: the wait for ci passed, the macOS smoke gate and
 * publish's two checks. Each runs once in its job, on every run, as a run step with the env it has
 * today, so its failure fails the job: an `if:` could skip it, a `continue-on-error:` could let it
 * fail, and a shell, a `uses:` or another env could make it pass without checking. Each carries only
 * the keys it has today: a `working-directory` could run another copy of a script, and a
 * `timeout-minutes` is held so the shape stays exact. The wait keeps `id: ci`, which ci-gate's
 * `attempt` output reads, and publish checks that attempt.
 *
 * Out of this guard's reach, for a reviewer to read: a step that writes to `$GITHUB_ENV` (BASH_ENV,
 * NODE_OPTIONS) or `$GITHUB_PATH` changes every later step of its job, and an edit to a step's run
 * text changes what the step checks. The guard holds which steps run and how, not what they run.
 */
const TOKEN = "${{ github.token }}";
const SHA = "${{ needs.build.outputs.sha }}";
const RUN = "${{ needs.build.outputs.ci-run }}";
const DECIDING = [
  {
    job: "ci-gate",
    label: '"Wait for ci passed"',
    is: (step) => step?.name === "Wait for ci passed",
    id: "ci",
    env: { GH_TOKEN: TOKEN, SHA, RUN },
  },
  {
    job: "smoke-macos-gate",
    label: "the ci-green smoke-macos step",
    is: (step) => typeof step?.run === "string" && /\bci-green\.mjs\s+smoke-macos\b/.test(step.run),
    env: { GH_TOKEN: TOKEN },
  },
  {
    job: "publish",
    label: '"ci still passed"',
    is: (step) => step?.name === "ci still passed",
    env: { GH_TOKEN: TOKEN, SHA, RUN, EXPECTED_ATTEMPT: "${{ needs.ci-gate.outputs.attempt }}" },
  },
  {
    job: "publish",
    label: '"The macOS smoke did not fail since its gate"',
    is: (step) => step?.name === "The macOS smoke did not fail since its gate",
    env: { GH_TOKEN: TOKEN },
  },
];

const DECIDING_KEYS = new Set(["name", "id", "env", "run"]);
const CI_GATE_OUTPUTS = { attempt: "${{ steps.ci.outputs.attempt }}" };

function checkDeciding(workflow) {
  for (const { job, label, is, id, env } of DECIDING) {
    const steps = (workflow.jobs[job].steps ?? []).filter(is);
    if (steps.length !== 1) throw new Error(`${job} must have exactly one step ${label}, got ${steps.length}`);
    const [step] = steps;
    const name = `${job} step ${label}`;
    if (step.if !== undefined) throw new Error(`${name} may not carry if:, got if: ${step.if}`);
    if (step["continue-on-error"] !== undefined && step["continue-on-error"] !== false)
      throw new Error(`${name} may not continue on error, got: ${step["continue-on-error"]}`);
    if (typeof step.run !== "string" || step.uses !== undefined) throw new Error(`${name} must be a run step`);
    if (step.shell !== undefined) throw new Error(`${name} may not set shell, got: ${step.shell}`);
    if (!isDeepStrictEqual(step.env, env))
      throw new Error(`${name} must have env: ${JSON.stringify(env)}, got ${JSON.stringify(step.env)}`);
    if (step.id !== id) throw new Error(`${name} must have id: ${id ?? "none"}, got ${JSON.stringify(step.id)}`);
    const extra = Object.keys(step).filter((key) => !DECIDING_KEYS.has(key));
    if (extra.length) throw new Error(`${name} may only have name, id, env and run, got ${extra.join(", ")}`);
  }
  const outputs = workflow.jobs["ci-gate"].outputs;
  if (!isDeepStrictEqual(outputs, CI_GATE_OUTPUTS))
    throw new Error(`ci-gate must have outputs: ${JSON.stringify(CI_GATE_OUTPUTS)}, got ${JSON.stringify(outputs)}`);
  // ci-green.mjs and publish's macOS check find the macOS smoke by its job name. A rename alone fails
  // closed, but a rename plus another job given that name would let publish read the other job.
  const macos = workflow.jobs["smoke-macos"];
  if (macos.name !== SMOKE_MACOS_JOB)
    throw new Error(`smoke-macos must be named "${SMOKE_MACOS_JOB}", got ${JSON.stringify(macos.name)}`);
  const check = workflow.jobs.publish.steps.find(DECIDING[3].is);
  if (!check.run.includes(`select(.name == "${SMOKE_MACOS_JOB}")`))
    throw new Error(`publish's macOS check must look for the job "${SMOKE_MACOS_JOB}"`);
}

/**
 * Workflow, job and step keys in lower case only: GitHub may read `If:` or `Env:` as `if:` or `env:`,
 * which every check here reads by its lower-case name. Values (env names, `with:` inputs) are free.
 */
function checkKeyCase(workflow) {
  const lower = (keys, where) => {
    for (const key of keys)
      if (key !== key.toLowerCase()) throw new Error(`${where} has the key "${key}": write keys in lower case`);
  };
  lower(Object.keys(workflow), "release.yml");
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (!job || typeof job !== "object" || Array.isArray(job)) continue;
    lower(Object.keys(job), `job ${id}`);
    for (const [i, step] of (Array.isArray(job.steps) ? job.steps : []).entries())
      if (step && typeof step === "object") lower(Object.keys(step), `${id} step ${i + 1}`);
  }
}

export function checkSmoke(source) {
  const workflow = parse(source, { merge: true, uniqueKeys: true });
  if (!workflow || typeof workflow.jobs !== "object" || !workflow.jobs || Array.isArray(workflow.jobs))
    throw new Error("Release workflow must have jobs");
  checkKeyCase(workflow);
  const installers = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (!job || typeof job !== "object" || Array.isArray(job)) throw new Error(`Invalid job: ${id}`);
    if (job.steps === undefined && job.uses) continue;
    if (!Array.isArray(job.steps)) throw new Error(`Invalid steps: ${id}`);
    if (job.steps.some((step) => typeof step?.run === "string" && /\bnpm\s+install\s+--global\b/.test(step.run)))
      installers.push(id);
  }
  for (const key of ["defaults", "env"])
    if (workflow[key] !== undefined)
      throw new Error(`release.yml may not set ${key}, got ${JSON.stringify(workflow[key])}`);
  for (const [id, expected] of Object.entries(SHAPES)) {
    const job = workflow.jobs[id];
    if (!job) throw new Error(`release.yml must have the ${id} job`);
    for (const key of SHAPED)
      if (!isDeepStrictEqual(job[key], expected[key]))
        throw new Error(
          `${id} must have ${key}: ${JSON.stringify(expected[key]) ?? "none"}, got ${JSON.stringify(job[key])}`,
        );
  }
  checkDeciding(workflow);
  for (const id of ["smoke", "smoke-macos"]) {
    const names = (workflow.jobs[id].steps ?? []).map((step) => step?.name);
    for (const required of [VERIFY, INSTALL, START, ...STEP_IF.keys(), CRITICAL])
      if (names.filter((name) => name === required).length !== 1)
        throw new Error(`${id} must have exactly one step named "${required}"`);
  }
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const [i, step] of (job.steps ?? []).entries()) {
      const registry = typeof step?.run === "string" && /\blocal-registry\.mjs\b/.test(step.run);
      if (!["smoke", "smoke-macos"].includes(id) && !registry) continue;
      const name = `${id} step ${i + 1}${step?.name ? ` (${step.name})` : ""}`;
      const smoke = id === "smoke" || id === "smoke-macos";
      const allowed = !smoke
        ? undefined
        : typeof step?.uses === "string" && step.uses.startsWith(HARDEN)
          ? "runner.os == 'Linux'"
          : STEP_IF.get(step?.name);
      if (step?.if !== undefined && !(typeof step.if === "string" && step.if.trim() === allowed))
        throw new Error(`${name} may only carry ${allowed ? `if: ${allowed}` : "no if:"}, got if: ${step.if}`);
      if (step?.shell !== undefined) throw new Error(`${name} may not set shell, got: ${step.shell}`);
      const env = smoke && step?.name === VERIFY ? VERIFY_ENV : undefined;
      if (!isDeepStrictEqual(step?.env, env))
        throw new Error(`${name} must have env: ${JSON.stringify(env) ?? "none"}, got ${JSON.stringify(step?.env)}`);
      const lenient = step?.["continue-on-error"];
      const mayFail = smoke && step?.name === CRITICAL;
      if (lenient !== undefined && lenient !== false && !(mayFail && lenient === MACOS_ONLY))
        throw new Error(`${name} may not continue on error${mayFail ? " except on macOS" : ""}, got: ${lenient}`);
    }
  }
  if (installers.sort().join(",") !== "smoke,smoke-macos")
    throw new Error(`Review the zizmor ignore: global install appears in ${installers.join(", ")}`);
  for (const id of installers) {
    const job = workflow.jobs[id];
    if (/secrets|id-token/i.test(JSON.stringify(job))) throw new Error(`${id} must not use secrets or id-token`);
    const permissions = job.permissions;
    if (
      !permissions ||
      typeof permissions !== "object" ||
      Array.isArray(permissions) ||
      Object.keys(permissions).length !== 1 ||
      permissions.contents !== "read"
    )
      throw new Error(`${id} must have only contents: read`);
  }
}

/**
 * release-smoke-macos.yml, which runs a release run's macOS smoke again when GitHub gave it no
 * runner (scripts/standalone-retry.mjs dispatches it). It exists to keep that late run out of
 * release.yml's concurrency group: a rerun inside the release run holds release-refs/heads/main
 * while it waits for a macOS runner. So it is only dispatched, never called (a job of release.yml
 * that `uses` it runs inside the release run and its group), its group is its own, one per release
 * run, and it holds no write token. Its steps are the release's macOS smoke steps, with the
 * differences a run outside the release needs and nothing else: the dispatch's inputs checked
 * first, the version commit and the release run's artifact from those inputs, the digests the
 * build job outputs read from the artifact's plan.json by the build job's own step (so the step
 * that checks the tarballs against them is the release's), and no Harden-Runner, which the smoke
 * only runs on Linux.
 */
export const LATE_SMOKE_GROUP = "release-smoke-macos-${{ inputs.run-id }}";
// The step that checks the dispatch's inputs, script included: it reads them only through env,
// and a job that fails it runs nothing with them. Pinned here because the release build runs the
// guards but not the script tests.
const LATE_INPUTS = {
  name: "A release run and a commit",
  env: { RUN: "${{ inputs.run-id }}", SHA: "${{ inputs.sha }}" },
  run: [
    `case "$RUN" in '' | *[!0-9]*) echo "::error::run-id must be a run id, got '$RUN'"; exit 1 ;; esac`,
    'if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]]; then',
    `  echo "::error::sha must be a full commit sha, got '$SHA'"`,
    "  exit 1",
    "fi",
    "",
  ].join("\n"),
};

export function checkLateSmoke(releaseSource, lateSource) {
  const release = parse(releaseSource, { merge: true, uniqueKeys: true });
  const late = parse(lateSource, { merge: true, uniqueKeys: true });
  const where = "release-smoke-macos.yml";
  const triggers = Object.keys(late?.on ?? {});
  if (!isDeepStrictEqual(triggers, ["workflow_dispatch"]))
    throw new Error(`${where} must run on workflow_dispatch only, got ${JSON.stringify(triggers)}`);
  for (const [id, job] of Object.entries(release.jobs))
    if (typeof job?.uses === "string" && job.uses.includes(where))
      throw new Error(`release.yml job ${id} calls ${where}: it would run inside the release concurrency group`);
  const group = { group: LATE_SMOKE_GROUP, "cancel-in-progress": false };
  if (!isDeepStrictEqual(late.concurrency, group) || late.concurrency.group === release.concurrency?.group)
    throw new Error(
      `${where} must have concurrency: ${JSON.stringify(group)}, got ${JSON.stringify(late.concurrency)}`,
    );
  for (const key of ["defaults", "env"])
    if (late[key] !== undefined) throw new Error(`${where} may not set ${key}, got ${JSON.stringify(late[key])}`);
  if (!isDeepStrictEqual(late.permissions, {}))
    throw new Error(`${where} must have permissions: {} at the top, got ${JSON.stringify(late.permissions)}`);
  const ids = Object.keys(late.jobs ?? {});
  if (!isDeepStrictEqual(ids, ["smoke-macos"])) throw new Error(`${where} must have one job, smoke-macos, got ${ids}`);
  const job = late.jobs["smoke-macos"];
  const smoke = release.jobs["smoke-macos"];
  if (job.name !== SMOKE_MACOS_JOB || job["runs-on"] !== smoke["runs-on"])
    throw new Error(`${where} smoke-macos must be "${SMOKE_MACOS_JOB}" on ${smoke["runs-on"]}`);
  // An environment or a job-level group is refused too: the job needs neither, and a group could
  // be the release's.
  for (const key of [...SHAPED, "environment", "concurrency"])
    if (key !== "runs-on" && job[key] !== undefined) throw new Error(`${where} smoke-macos may not set ${key}`);
  if (
    !isDeepStrictEqual(job.permissions, { actions: "read", contents: "read" }) ||
    /secrets|id-token/i.test(JSON.stringify(job))
  )
    throw new Error(`${where} smoke-macos must have only actions: read and contents: read, no secrets or id-token`);
  if (job["timeout-minutes"] !== smoke["timeout-minutes"])
    throw new Error(
      `${where} smoke-macos must time out as the release's does, after ${smoke["timeout-minutes"]} minutes`,
    );
  const [inputs, ...rest] = job.steps ?? [];
  if (!isDeepStrictEqual(Object.keys(inputs ?? {}), ["name", "env", "run"]) || inputs.name !== LATE_INPUTS.name)
    throw new Error(`${where} must start with the step "${LATE_INPUTS.name}", with only name, env and run`);
  if (!isDeepStrictEqual(inputs.env, LATE_INPUTS.env))
    throw new Error(`${where} step "${LATE_INPUTS.name}" must have env: ${JSON.stringify(LATE_INPUTS.env)}`);
  if (typeof inputs.run !== "string" || inputs.run.includes("${{"))
    throw new Error(`${where} step "${LATE_INPUTS.name}" must read the inputs through env, not \${{ }} in its script`);
  if (inputs.run !== LATE_INPUTS.run)
    throw new Error(`${where} step "${LATE_INPUTS.name}" must run exactly: ${JSON.stringify(LATE_INPUTS.run)}`);
  const { if: _, ...files } = release.jobs.build.steps.find((step) => step?.id === "files");
  const expected = smoke.steps
    .filter((step) => !(typeof step?.uses === "string" && step.uses.startsWith(HARDEN)))
    .flatMap((step) => {
      const uses = typeof step?.uses === "string" ? step.uses : "";
      if (uses.startsWith("actions/checkout@")) return [{ ...step, with: { ...step.with, ref: "${{ inputs.sha }}" } }];
      if (uses.startsWith("actions/download-artifact@")) {
        const artifact = { "run-id": "${{ inputs.run-id }}", "github-token": "${{ github.token }}" };
        return [{ ...step, with: { ...step.with, ...artifact } }, files];
      }
      if (step?.name === VERIFY) return [{ ...step, env: { FILES: "${{ steps.files.outputs.files }}" } }];
      return [step];
    });
  if (!isDeepStrictEqual(rest, expected)) {
    const at = expected.findIndex((step, i) => !isDeepStrictEqual(rest[i], step));
    const index = at === -1 ? expected.length : at;
    throw new Error(
      `${where} step ${index + 2} must be the release smoke's ${JSON.stringify(expected[index] ?? "end")}, got ${JSON.stringify(rest[index] ?? "none")}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = (file) => readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
  checkSmoke(read("release.yml"));
  checkLateSmoke(read("release.yml"), read("release-smoke-macos.yml"));
}
