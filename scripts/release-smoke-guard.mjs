import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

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
