import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function checkSmoke(workflow) {
  for (const marker of ["&smoke-steps", "*smoke-steps"]) {
    if (workflow.split(marker).length !== 2) throw new Error(`Expected exactly one ${marker}`);
  }
  for (const id of ["smoke", "smoke-macos"]) {
    const job = new RegExp(`^  ${id}:\\s*\\n([\\s\\S]*?)(?=^  [\\w-]+:|$(?![\\s\\S]))`, "m").exec(workflow)?.[1];
    if (!job) throw new Error(`Missing release job: ${id}`);
    const marker = id === "smoke" ? "&smoke-steps" : "*smoke-steps";
    if (!job.includes(`steps: ${marker}`)) throw new Error(`Missing ${marker} in ${id}`);
    if (/\bsecrets\s*[.[]|\(\s*secrets\s*\)|\bsecrets\s*:\s*inherit\b|\bid-token\b/i.test(job))
      throw new Error(`${id} must not use secrets or id-token`);
    const permissions = [...job.matchAll(/^ {4}permissions:[^\n]*\n(?:^ {6}[^\n]*\n)*/gm)];
    if (
      permissions.length !== 1 ||
      !/^ {4}permissions:\s*\n {6}contents: read(?:\s*#.*)?\s*\n$/.test(permissions[0][0])
    )
      throw new Error(`${id} must have only contents: read`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkSmoke(readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"));
}
