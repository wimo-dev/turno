import {
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  openSync,
  readdirSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { RotateConfig } from "../config.js";
import { atomicWrite } from "../journal.js";
import { PRIVATE_FILE_MODE, ensurePrivateDir, paths, writePrivateFile } from "../paths.js";
import { hasFields, isRecord, readState } from "../state-file.js";
import type { TerminalRef } from "./sessions.js";

/**
 * What `turno rotate` keeps on disk, under `<state>/rotate/`: one claim per session it is moving
 * (`<sessionId>.json`), an append-only `log.jsonl`, and a `paused` flag. Every file is private (0600).
 * Times are epoch seconds.
 */

export type ClaimState = "claimed" | "instructed" | "ready" | "ended" | "launched" | "done" | "failed" | "stale";

const STATES: readonly ClaimState[] = [
  "claimed",
  "instructed",
  "ready",
  "ended",
  "launched",
  "done",
  "failed",
  "stale",
];

export interface Claim {
  version: 1;
  sessionId: string;
  source: string;
  target: string;
  state: ClaimState;
  startedAt: number;
  updatedAt: number;
  /** The terminal the session ran in. */
  terminal?: TerminalRef;
  /** The terminal rotate opened when the old one closed with the session. */
  newTerminal?: TerminalRef;
  /** What went wrong, or what was not confirmed. */
  note?: string;
  /** Percent used of the window that triggered, for the resume prompt. */
  percent?: number;
  /** When that window resets, for the resume prompt. */
  resetsAt?: number;
}

const CLAIM_VERSION = 1;

function isTerminalRef(v: unknown): v is TerminalRef {
  if (!isRecord(v)) return false;
  if (v.kind === "orca") return typeof v.handle === "string";
  return v.kind === "tmux" && typeof v.pane === "string" && (v.socket === undefined || typeof v.socket === "string");
}

function isClaim(v: unknown): v is Claim {
  return (
    hasFields(v, {
      sessionId: "string",
      source: "string",
      target: "string",
      state: "string",
      startedAt: "number",
      updatedAt: "number",
    }) &&
    STATES.includes(v.state as ClaimState) &&
    (v.terminal === undefined || isTerminalRef(v.terminal)) &&
    (v.newTerminal === undefined || isTerminalRef(v.newTerminal)) &&
    (v.note === undefined || typeof v.note === "string")
  );
}

function rotateDir(env: NodeJS.ProcessEnv): string {
  return join(paths(env).state, "rotate");
}

function claimFile(env: NodeJS.ProcessEnv, sessionId: string): string {
  // A session id names a file: nothing that could leave the folder.
  if (!/^[\w.-]+$/.test(sessionId) || sessionId.startsWith(".")) throw new Error(`not a session id: ${sessionId}`);
  return join(rotateDir(env), `${sessionId}.json`);
}

const claimText = (claim: Claim) => `${JSON.stringify(claim, null, 2)}\n`;

/** The claim on a session, or undefined when there is none or it cannot be read. */
export function readClaim(env: NodeJS.ProcessEnv, sessionId: string): Claim | undefined {
  return readState(claimFile(env, sessionId), isClaim, CLAIM_VERSION);
}

/** Write a claim, replacing any claim on the same session, atomically. */
export function writeClaim(env: NodeJS.ProcessEnv, claim: Claim): void {
  const file = claimFile(env, claim.sessionId);
  ensurePrivateDir(rotateDir(env), env);
  atomicWrite(file, claimText(claim), PRIVATE_FILE_MODE);
}

/** Write `text` to `file` only when nothing is there: false when something is. The whole file appears at once. */
function createExclusive(file: string, text: string): boolean {
  const tmp = `${file}.turno-${process.pid}.tmp`;
  atomicWrite(tmp, text, PRIVATE_FILE_MODE);
  try {
    // A hard link fails when the name exists, and never shows half a file.
    linkSync(tmp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Write a claim only when the session has none: false when one exists, even one being written by another
 * process at the same moment. A reader never sees half a claim.
 */
export function createClaim(env: NodeJS.ProcessEnv, claim: Claim): boolean {
  ensurePrivateDir(rotateDir(env), env);
  return createExclusive(claimFile(env, claim.sessionId), claimText(claim));
}

/**
 * Replace a stale claim with `claim`; true for exactly one of the processes that try with the same stale
 * claim. The winner is the one that creates `<id>.json.stale-<startedAt>` (which keeps the old claim); it
 * then removes the old claim, as long as it is still the same one, and creates its own exclusively.
 */
export function takeOverClaim(env: NodeJS.ProcessEnv, stale: Claim, claim: Claim): boolean {
  const file = claimFile(env, stale.sessionId);
  ensurePrivateDir(rotateDir(env), env);
  if (!createExclusive(`${file}.stale-${stale.startedAt}`, claimText(stale))) return false;
  const now = readClaim(env, stale.sessionId);
  if (now && (now.startedAt !== stale.startedAt || now.updatedAt !== stale.updatedAt || now.state !== stale.state))
    return false;
  rmSync(file, { force: true });
  return createClaim(env, claim);
}

/**
 * How long a claim holds its session without a change: 30 minutes, or ready_timeout and 5 minutes when
 * that is longer, since a rotation waits up to ready_timeout between two writes of its claim.
 */
export function staleAfterSeconds(config: RotateConfig): number {
  return Math.max(30 * 60, Math.ceil(config.readyTimeoutMs / 1000) + 5 * 60);
}

/** Every claim that can be read, in no particular order. */
export function listClaims(env: NodeJS.ProcessEnv): Claim[] {
  let names: string[];
  try {
    names = readdirSync(rotateDir(env));
  } catch {
    return [];
  }
  const out: Claim[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const claim = readState(join(rotateDir(env), name), isClaim, CLAIM_VERSION);
    if (claim) out.push(claim);
  }
  return out;
}

/** Append one line to log.jsonl. Each line has `at` (epoch seconds), now unless the entry names it. */
export function appendLog(env: NodeJS.ProcessEnv, entry: Record<string, unknown>): void {
  ensurePrivateDir(rotateDir(env), env);
  const fd = openSync(join(rotateDir(env), "log.jsonl"), "a", PRIVATE_FILE_MODE);
  try {
    if (fstatSync(fd).mode & 0o077) fchmodSync(fd, PRIVATE_FILE_MODE);
    writeSync(fd, `${JSON.stringify({ at: Math.floor(Date.now() / 1000), ...entry })}\n`);
  } finally {
    closeSync(fd);
  }
}

/**
 * What `turno rotate ready` does: the session says it has paused. Moves an instructed claim to ready and
 * returns true; false with no claim or a claim in any other state.
 */
export function markReady(env: NodeJS.ProcessEnv, sessionId: string): boolean {
  const claim = readClaim(env, sessionId);
  if (claim?.state !== "instructed") return false;
  const at = Math.floor(Date.now() / 1000);
  writeClaim(env, { ...claim, state: "ready", updatedAt: at });
  appendLog(env, { at, sessionId, event: "ready", source: claim.source, target: claim.target });
  return true;
}

const pausedFile = (env: NodeJS.ProcessEnv) => join(rotateDir(env), "paused");

/** Whether `turno rotate pause` stopped the deciding. */
export function isPaused(env: NodeJS.ProcessEnv): boolean {
  return existsSync(pausedFile(env));
}

export function setPaused(env: NodeJS.ProcessEnv, on: boolean): void {
  if (on) writePrivateFile(pausedFile(env), `${Math.floor(Date.now() / 1000)}\n`, env);
  else rmSync(pausedFile(env), { force: true });
}
