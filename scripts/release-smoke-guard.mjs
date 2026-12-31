import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

/**
 * The only conditions a smoke step, or a step that starts the local registry, may carry. Both hold
 * on the Linux x64 runner of the smoke that publish needs, so no step of that smoke is ever skipped,
 * and neither reads anything but the runner. The only continue-on-error allowed is macOS's.
 */
const RUNNER_CONDITIONS = new Set(["runner.os == 'Linux'", "runner.os == 'Linux' && runner.arch == 'X64'"]);
const MACOS_ONLY = "${{ runner.os == 'macOS' }}";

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
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const [i, step] of (job.steps ?? []).entries()) {
      const registry = typeof step?.run === "string" && /\blocal-registry\.mjs\b/.test(step.run);
      if (!["smoke", "smoke-macos"].includes(id) && !registry) continue;
      const name = `${id} step ${i + 1}${step?.name ? ` (${step.name})` : ""}`;
      if (step?.if !== undefined && !(typeof step.if === "string" && RUNNER_CONDITIONS.has(step.if.trim())))
        throw new Error(`${name} may only run on the Linux smoke runner's own condition, got if: ${step.if}`);
      const lenient = step?.["continue-on-error"];
      if (lenient !== undefined && lenient !== false && lenient !== MACOS_ONLY)
        throw new Error(`${name} may only continue on error on macOS, got: ${lenient}`);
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
