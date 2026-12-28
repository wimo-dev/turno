import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { browserPaths, replaceFileSync } from "turno-core/paths";
import { type SecretStore, requireSecretStore } from "turno-core/secrets";
import { type FlowStep, assertFlowName, flowPath } from "./flows.js";
import { identityStateDir } from "./ids.js";
import { identitySettingsPath } from "./settings.js";
import { VAULT_NAMES, vaultItem, vaultSite } from "./vault.js";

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

/** Installs a complete private key, with the first writer winning when suites start together. */
function flowRunsKey(env: NodeJS.ProcessEnv): Buffer {
  const dir = browserPaths(env).identityStateDir;
  const file = join(dir, "flow-runs.key");
  let key = readIfPresent(file);
  if (!key) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, randomBytes(32), { mode: 0o600, flag: "wx", flush: true });
      linkSync(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(temporary, { force: true });
    }
    key = readFileSync(file);
  }
  if (key.length !== 32 || (process.platform !== "win32" && (statSync(file).mode & 0o777) !== 0o600))
    throw new Error("Flow run state needs a private key file with mode 600.");
  return key;
}

/** Retry-only suites use a key in memory and leave no cache files. */
export function flowRunHasher(id: string, env: NodeJS.ProcessEnv, persistent: boolean) {
  let key: Buffer | undefined;
  let store: SecretStore | undefined;
  return (name: string) =>
    flowRunHash(id, name, env, async (site) => {
      key ??= persistent ? flowRunsKey(env) : randomBytes(32);
      store ??= requireSecretStore(env);
      const item = vaultItem(id, site);
      let credential: string | undefined;
      try {
        credential = await store.get(item);
      } catch {
        throw new Error(`Could not read the vault entry "${site}" for this suite.`);
      }
      return createHmac("sha256", key)
        .update(JSON.stringify([item, credential ?? null]))
        .digest();
    });
}

function savedSteps(input: Buffer): FlowStep[] {
  try {
    const data = JSON.parse(input.toString()) as { steps?: FlowStep[] } | null;
    return Array.isArray(data?.steps) ? data.steps : [];
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }
}

/** Binds the flow, its inputs and the keyed digests of referenced credentials to the effective identity. */
async function flowRunHash(
  id: string,
  name: string,
  env: NodeJS.ProcessEnv,
  fingerprint: (site: string) => Promise<Buffer>,
): Promise<string | undefined> {
  const flow = readIfPresent(flowPath(id, name, env));
  if (!flow) return undefined;
  const hash = createHash("sha256");
  const add = (value: Buffer | string | undefined) => {
    if (value === undefined) hash.update("missing:");
    else hash.update(`${Buffer.byteLength(value)}:`).update(value);
  };
  const sites = new Set<string>();
  const visited = new Map([[name, 0]]);
  const visit = (input: Buffer, depth: number) => {
    add(input);
    for (const step of savedSteps(input)) {
      const site = step?.args?.site;
      if (step?.tool === "browser_login" && typeof site === "string" && VAULT_NAMES.site.test(site)) sites.add(site);
      const child = step?.args?.flow;
      if (step?.tool !== "browser_replay" || typeof child !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(child))
        continue;
      // Replay follows at most three nested levels.
      const childDepth = depth + 1;
      if (childDepth > 3 || (visited.get(child) ?? Number.POSITIVE_INFINITY) <= childDepth) continue;
      visited.set(child, childDepth);
      add(child);
      const nested = readIfPresent(flowPath(id, child, env));
      if (nested) visit(nested, childDepth);
      else add(undefined);
    }
  };
  add(id);
  add(readIfPresent(identitySettingsPath(id, env)));
  visit(flow, 0);
  for (const site of [...sites].sort()) {
    const entry = vaultSite(id, site, env);
    add(JSON.stringify([site, entry ?? null]));
    if (entry) add(await fingerprint(site));
  }
  return hash.digest("hex");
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
  throw new Error(`Could not read the last run of "${name}". Remove ${file} and run the suite again.`);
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
