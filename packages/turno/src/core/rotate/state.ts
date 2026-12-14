import {
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { RotateConfig } from "../config.js";
import { atomicWrite } from "../journal.js";
import { PRIVATE_FILE_MODE, ensurePrivateDir, paths, writePrivateFile } from "../paths.js";
import { hasFields, isRecord, readState } from "../state-file.js";
import type { Sample } from "./decide.js";
import type { TerminalRef } from "./sessions.js";

/**
 * What `turno rotate` keeps on disk, under `<state>/rotate/`: one claim per session it is moving
 * (`<sessionId>.json`), an append-only `log.jsonl`, the last hour of usage samples (`samples.json`) and a
 * `paused` flag. Every file is private (0600). Times are epoch seconds.
 */

type ClaimState = "claimed" | "instructed" | "ready" | "ended" | "launched" | "done" | "failed" | "stale";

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
  return (
    v.kind === "tmux" &&
    typeof v.pane === "string" &&
    (v.socket === undefined || typeof v.socket === "string") &&
    (v.session === undefined || typeof v.session === "string")
  );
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

/** The folder rotate keeps its files in, and where the service writes `watch.log`. */
export function rotateDir(env: NodeJS.ProcessEnv): string {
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
  const marker = `${file}.stale-${stale.startedAt}`;
  if (!createExclusive(marker, claimText(stale))) return false;
  const now = readClaim(env, stale.sessionId);
  if (now && !sameClaim(now, stale)) {
    // Its owner wrote it meanwhile: no takeover, and no marker left to block the next one.
    rmSync(marker, { force: true });
    return false;
  }
  rmSync(file, { force: true });
  return createClaim(env, claim);
}

const sameClaim = (a: Claim, b: Claim) =>
  a.startedAt === b.startedAt && a.updatedAt === b.updatedAt && a.state === b.state;

/**
 * Replace a claim that nobody moves any more (done, or let go as stale) with `claim`, leaving no marker:
 * under the claim lock, as long as it is still the one read. False when it changed, the lock is busy, or
 * another rotation created its claim first.
 */
export function replaceClaim(env: NodeJS.ProcessEnv, old: Claim, claim: Claim): boolean {
  return (
    withClaimLock(env, old.sessionId, 0, () => {
      const now = readClaim(env, old.sessionId);
      if (now && !sameClaim(now, old)) return false;
      rmSync(claimFile(env, old.sessionId), { force: true });
      return createClaim(env, claim);
    }) ?? false
  );
}

/**
 * How long a claim holds its session without a change: 30 minutes, or ready_timeout and 5 minutes when
 * that is longer, since a rotation waits up to ready_timeout between two writes of its claim.
 */
export function staleAfterSeconds(config: Pick<RotateConfig, "readyTimeoutMs">): number {
  return Math.max(30 * 60, Math.ceil(config.readyTimeoutMs / 1000) + 5 * 60);
}

/**
 * Whether nobody moves a claim any more: marked stale, or past `staleAfterSeconds` without a change and
 * neither done nor failed. `config` is undefined without a [rotate] table (the default ready_timeout).
 */
export function claimIsStale(claim: Claim, now: number, config: RotateConfig | undefined): boolean {
  if (claim.state === "stale") return true;
  if (claim.state === "done" || claim.state === "failed") return false;
  return now - claim.updatedAt >= staleAfterSeconds(config ?? { readyTimeoutMs: 10 * 60_000 });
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

/** Past this size, log.jsonl becomes log.1.jsonl (replacing the one before) and a new log starts. */
export const LOG_MAX_BYTES = 2 * 1024 * 1024;

const logFile = (env: NodeJS.ProcessEnv) => join(rotateDir(env), "log.jsonl");

/**
 * Append one line to log.jsonl. Each line has `at` (epoch seconds), now unless the entry names it. A log
 * past LOG_MAX_BYTES is first moved to log.1.jsonl, so the two files together stay under twice that.
 */
export function appendLog(env: NodeJS.ProcessEnv, entry: Record<string, unknown>): void {
  ensurePrivateDir(rotateDir(env), env);
  const file = logFile(env);
  try {
    if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, join(rotateDir(env), "log.1.jsonl"));
  } catch {
    // no log yet, or another process moved it a moment ago
  }
  const fd = openSync(file, "a", PRIVATE_FILE_MODE);
  try {
    if (fstatSync(fd).mode & 0o077) fchmodSync(fd, PRIVATE_FILE_MODE);
    writeSync(fd, `${JSON.stringify({ at: Math.floor(Date.now() / 1000), ...entry })}\n`);
  } finally {
    closeSync(fd);
  }
}

/** Sleep without a timer: the lock is held for one read and one write. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn` holding a lock folder next to a session's claim, so two read-then-write changes (the owner's
 * heartbeat and `turno rotate ready`) never undo each other. Waits up to `waitMs`, then gives up
 * (undefined). A lock older than 10 s is left by a crash and taken over.
 */
function withClaimLock<T>(env: NodeJS.ProcessEnv, sessionId: string, waitMs: number, fn: () => T): T | undefined {
  const lock = `${claimFile(env, sessionId)}.lock`;
  ensurePrivateDir(rotateDir(env), env);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) rmdirSync(lock);
      } catch {
        // removed by its holder meanwhile
      }
      if (Date.now() >= deadline) return undefined;
      pause(10);
    }
  }
  try {
    return fn();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // already gone
    }
  }
}

/**
 * What `turno rotate ready` does: the session says it has paused. Moves an instructed claim to ready and
 * returns true; false with no claim or a claim in any other state.
 */
export function markReady(env: NodeJS.ProcessEnv, sessionId: string): boolean {
  return (
    withClaimLock(env, sessionId, 2000, () => {
      const claim = readClaim(env, sessionId);
      if (claim?.state !== "instructed") return false;
      const at = Math.floor(Date.now() / 1000);
      writeClaim(env, { ...claim, state: "ready", updatedAt: at });
      appendLog(env, { at, sessionId, event: "ready", source: claim.source, target: claim.target });
      return true;
    }) ?? false
  );
}

/**
 * The owner's heartbeat: set `updatedAt` of the claim begun at `startedAt`, keeping all else as it is on
 * disk (a ready the session wrote stays). False when the claim is another one now, was marked stale, or
 * the lock is busy (the next heartbeat tries again).
 */
export function touchClaim(env: NodeJS.ProcessEnv, sessionId: string, startedAt: number, at: number): boolean {
  return (
    withClaimLock(env, sessionId, 0, () => {
      const claim = readClaim(env, sessionId);
      // A claim a tick marked stale is no longer its owner's: refreshing it would make it hold again.
      if (claim?.startedAt !== startedAt || claim.state === "stale") return false;
      writeClaim(env, { ...claim, updatedAt: at });
      return true;
    }) ?? false
  );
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

/** One line of log.jsonl: `at` and `event` always, the rest by event. */
export interface LogEntry {
  at: number;
  event: string;
  sessionId?: string;
  [key: string]: unknown;
}

/** How much of the end of log.jsonl `readLog` reads. */
const LOG_TAIL_BYTES = 256 * 1024;

/** The last `count` lines of log.jsonl that can be read, oldest first; only the end of the file is read. */
export function readLog(env: NodeJS.ProcessEnv, count: number): LogEntry[] {
  let text: string;
  try {
    const fd = openSync(logFile(env), "r");
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, LOG_TAIL_BYTES);
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, size - length);
      text = buf.toString("utf8");
      // A cut first line is not a whole entry.
      if (length < size) text = text.slice(text.indexOf("\n") + 1);
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  const out: LogEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (isRecord(v) && typeof v.at === "number" && typeof v.event === "string") out.push(v as LogEntry);
    } catch {
      // a line cut by a crash
    }
  }
  return out.slice(-count);
}

/** One rotation into a profile, kept for a day: the per-session caps and the headroom handed out. */
export interface Assignment {
  sessionId: string;
  source: string;
  target: string;
  at: number;
}

/** Assignments are kept this long: the per-session cap counts a day, the headroom an hour. */
const ASSIGNMENTS_KEEP = 24 * 60 * 60;

function isAssignments(v: unknown): v is { version: 1; assignments: Assignment[] } {
  return (
    isRecord(v) &&
    Array.isArray(v.assignments) &&
    v.assignments.every((a) => hasFields(a, { sessionId: "string", source: "string", target: "string", at: "number" }))
  );
}

const assignmentsFile = (env: NodeJS.ProcessEnv) => join(rotateDir(env), "assignments.json");

/** The rotations of the last day, oldest first (`now` in epoch seconds). */
export function readAssignments(env: NodeJS.ProcessEnv, now: number): Assignment[] {
  const all = readState(assignmentsFile(env), isAssignments, 1)?.assignments ?? [];
  return all.filter((a) => a.at > now - ASSIGNMENTS_KEEP);
}

/** Add a rotation to assignments.json, dropping those older than a day. */
export function recordAssignment(env: NodeJS.ProcessEnv, a: Assignment): void {
  const kept = [...readAssignments(env, a.at), a];
  ensurePrivateDir(rotateDir(env), env);
  atomicWrite(assignmentsFile(env), `${JSON.stringify({ version: 1, assignments: kept })}\n`, PRIVATE_FILE_MODE);
}

/** Remove a claim, as long as it is still the one read (a done claim past the day it counts for). */
export function pruneClaim(env: NodeJS.ProcessEnv, claim: Claim): boolean {
  return (
    withClaimLock(env, claim.sessionId, 0, () => {
      const now = readClaim(env, claim.sessionId);
      if (now?.startedAt !== claim.startedAt || now.state !== claim.state || now.updatedAt !== claim.updatedAt)
        return false;
      rmSync(claimFile(env, claim.sessionId), { force: true });
      return true;
    }) ?? false
  );
}

const SAMPLES_VERSION = 1;

const isWindow = (v: unknown) => v === null || typeof v === "number";

function isSamples(v: unknown): v is { version: 1; samples: Sample[] } {
  return (
    isRecord(v) &&
    Array.isArray(v.samples) &&
    v.samples.every(
      (s) =>
        isRecord(s) &&
        typeof s.profile === "string" &&
        typeof s.at === "number" &&
        isWindow(s.fiveHour) &&
        isWindow(s.week),
    )
  );
}

const samplesFile = (env: NodeJS.ProcessEnv) => join(rotateDir(env), "samples.json");

/** The usage samples the watcher kept, for the burn rate; empty when there are none. */
export function readSamples(env: NodeJS.ProcessEnv): Sample[] {
  return readState(samplesFile(env), isSamples, SAMPLES_VERSION)?.samples ?? [];
}

export function writeSamples(env: NodeJS.ProcessEnv, samples: Sample[]): void {
  ensurePrivateDir(rotateDir(env), env);
  atomicWrite(samplesFile(env), `${JSON.stringify({ version: SAMPLES_VERSION, samples })}\n`, PRIVATE_FILE_MODE);
}

/**
 * Mark a claim stale, keeping its `updatedAt` (so it holds nothing), as long as it is still the one read:
 * false when it changed meanwhile (its owner wrote it) or the lock is busy.
 */
export function markStale(env: NodeJS.ProcessEnv, claim: Claim): boolean {
  return (
    withClaimLock(env, claim.sessionId, 0, () => {
      const now = readClaim(env, claim.sessionId);
      if (now?.startedAt !== claim.startedAt || now.updatedAt !== claim.updatedAt || now.state !== claim.state)
        return false;
      writeClaim(env, { ...now, state: "stale" });
      return true;
    }) ?? false
  );
}

/** A copy of a replaced claim that `takeOverClaim` left next to the claim (`<id>.json.stale-<startedAt>`). */
export interface Marker {
  sessionId: string;
  /** File name in the rotate folder. */
  file: string;
}

/** Every marker a takeover left behind. */
export function listMarkers(env: NodeJS.ProcessEnv): Marker[] {
  let names: string[];
  try {
    names = readdirSync(rotateDir(env));
  } catch {
    return [];
  }
  const out: Marker[] = [];
  for (const name of names) {
    const m = /^(.+)\.json\.stale-\d+$/.exec(name);
    if (m?.[1]) out.push({ sessionId: m[1], file: name });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/** Remove the claim on a session and the markers of its takeovers: what was there. */
export function clearClaim(env: NodeJS.ProcessEnv, sessionId: string): { claim: boolean; markers: string[] } {
  const file = claimFile(env, sessionId);
  const claim = existsSync(file);
  rmSync(file, { force: true });
  const markers = listMarkers(env)
    .filter((m) => m.sessionId === sessionId)
    .map((m) => m.file);
  for (const m of markers) rmSync(join(rotateDir(env), m), { force: true });
  return { claim, markers };
}
