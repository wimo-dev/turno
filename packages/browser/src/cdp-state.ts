import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceFileSync, writePrivateFile } from "turno-core/paths";
import { identityStateDir } from "./ids.js";
import { readRuntimeLock, runtimeLockAlive } from "./runtime-lock.js";

interface EndpointState {
  pid: number;
  port: number;
  chromePid?: number;
  socket: string;
}

function statePath(id: string, env: NodeJS.ProcessEnv): string {
  return join(identityStateDir(id, env), "endpoint.json");
}

function readEndpoint(id: string, env: NodeJS.ProcessEnv): EndpointState | undefined {
  try {
    const state = JSON.parse(readFileSync(statePath(id, env), "utf8")) as EndpointState;
    if (Number.isSafeInteger(state.pid) && typeof state.socket === "string") return state;
  } catch {
    /* Missing or already removed. */
  }
  return undefined;
}

export async function closeIdentityEndpoint(id: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const state = readEndpoint(id, env);
  const lock = readRuntimeLock(id, env);
  if (!state || lock?.holder !== "cdp" || lock.nodePid !== state.pid || !runtimeLockAlive(lock)) return false;
  return await new Promise((resolve) => {
    const socket = connect(state.socket);
    socket.setTimeout(5_000, () => socket.destroy());
    let accepted = false;
    socket.on("data", (data: Buffer) => {
      if (data.toString() === "closing\n") accepted = true;
    });
    socket.on("error", () => {});
    socket.on("close", () => resolve(accepted));
  });
}

export async function serveEndpointControl(
  id: string,
  env: NodeJS.ProcessEnv,
  info: Omit<EndpointState, "socket" | "pid">,
  stop: () => void,
): Promise<() => void> {
  const file = statePath(id, env);
  const dir = process.platform === "win32" ? undefined : mkdtempSync(join(tmpdir(), "turno-cdp-"));
  const socket = dir ? join(dir, "control.sock") : `\\\\.\\pipe\\turno-cdp-${randomUUID()}`;
  const server = createServer((connection) => {
    connection.on("error", () => {});
    connection.end("closing\n");
    stop();
  });
  const temporary = `${file}.${process.pid}.tmp`;
  const close = () => {
    server.close();
    if (readEndpoint(id, env)?.pid === process.pid) rmSync(file, { force: true });
    if (dir) rmSync(dir, { recursive: true, force: true });
    rmSync(temporary, { force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    if (dir) chmodSync(socket, 0o600);
    const state: EndpointState = { ...info, pid: process.pid, socket };
    writePrivateFile(temporary, `${JSON.stringify(state)}\n`, env);
    replaceFileSync(temporary, file);
    return close;
  } catch (error) {
    close();
    throw error;
  }
}

export function recordEndpoint(
  id: string,
  env: NodeJS.ProcessEnv,
  type: string,
  fields: Record<string, unknown>,
): void {
  const file = join(identityStateDir(id, env), "endpoint.jsonl");
  if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= 1024 * 1024) renameSync(file, `${file}.1`);
  writeFileSync(file, `${JSON.stringify({ v: 0, ts: new Date().toISOString(), type, identity: id, ...fields })}\n`, {
    flag: "a",
    mode: 0o600,
  });
}
