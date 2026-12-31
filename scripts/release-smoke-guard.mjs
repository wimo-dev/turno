import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";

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
// The rest must be absent: a defaults shell, a container, services or env could make a step do
// nothing and pass.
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

export function checkSmoke(source) {
  const workflow = parse(source, { merge: true, uniqueKeys: true });
  if (!workflow || typeof workflow.jobs !== "object" || !workflow.jobs || Array.isArray(workflow.jobs))
    throw new Error("Release workflow must have jobs");
  for (const key of ["env", "defaults"]) {
    if (/secrets/i.test(JSON.stringify(workflow[key]) ?? "")) throw new Error(`Workflow ${key} must not use secrets`);
  }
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkSmoke(readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"));
}
