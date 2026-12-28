import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { replaceFileSync } from "turno-core/paths";
import { assertFlowName, flowPath } from "./flows.js";
import { identityStateDir } from "./ids.js";
import { identitySettingsPath } from "./settings.js";

export type FlowRunStatus = "passed" | "failed" | "flaky";

interface FlowRunRecord {
  hash: string;
  status: FlowRunStatus;
}

function stateFile(id: string, name: string, env: NodeJS.ProcessEnv): string {
  assertFlowName(name);
  return join(identityStateDir(id, env), "flow-runs", `${name}.json`);
}

function readIfPresent(file: string): Buffer | undefined {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Hashes the two files as read, with a distinct value for an identity with default settings. */
export function flowRunHash(id: string, name: string, env: NodeJS.ProcessEnv): string | undefined {
  const flow = readIfPresent(flowPath(id, name, env));
  if (!flow) return undefined;
  const settings = readIfPresent(identitySettingsPath(id, env));
  return createHash("sha256")
    .update(`${flow.length}:`)
    .update(flow)
    .update(settings ? `:${settings.length}:` : ":missing")
    .update(settings ?? "")
    .digest("hex");
}

export function readFlowRun(id: string, name: string, env: NodeJS.ProcessEnv): FlowRunRecord | undefined {
  const file = stateFile(id, name, env);
  const text = readIfPresent(file);
  if (!text) return undefined;
  try {
    const record = JSON.parse(text.toString()) as Partial<FlowRunRecord> | null;
    if (
      record &&
      typeof record.hash === "string" &&
      /^[a-f0-9]{64}$/.test(record.hash) &&
      (record.status === "passed" || record.status === "failed" || record.status === "flaky")
    )
      return { hash: record.hash, status: record.status };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new Error(`Could not read the last run of "${name}". Run the suite without --only-changed to replace ${file}.`);
}

/** A reader sees the previous result or the complete replacement. */
export function recordFlowRun(id: string, name: string, env: NodeJS.ProcessEnv, record: FlowRunRecord): void {
  const file = stateFile(id, name, env);
  const temporary = `${file}.${randomUUID()}.tmp`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
    replaceFileSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
