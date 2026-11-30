// What a committed result file says about the run that produced it: the exact command, the
// commit and versions measured, the machine and its load, and when it ran. A result without
// these cannot be dated or repeated, so every bench that writes `--out` starts its report here.

import { execFileSync } from "node:child_process";
import { cpus, loadavg, totalmem } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildVersions } from "./server.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function run(cmd, args, cwd = ROOT) {
  try {
    return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/**
 * The commit a checkout is at, the last commit that changed `dir` itself (for a build, its
 * package), and whether `dir` has uncommitted changes to tracked files.
 */
function commitOf(dir) {
  const sha = run("git", ["rev-parse", "HEAD"], dir);
  if (!sha) return undefined;
  const changedIn = run("git", ["log", "-1", "--format=%H", "--", "."], dir);
  const dirty = run("git", ["status", "--porcelain", "--untracked-files=no", "--", "."], dir);
  return { sha, ...(changedIn && changedIn !== sha ? { lastChangedIn: changedIn } : {}), dirty: Boolean(dirty) };
}

/** A time as the wall clock of a named time zone shows it, with its offset. */
function zonedTime(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  const offset = parts.timeZoneName === "GMT" ? "+00:00" : parts.timeZoneName.replace("GMT", "");
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

/**
 * The header of a result file, taken when the run starts. `bins` names the builds measured
 * (`{ before: path, after: path }`); each gets its versions and the commit of its checkout.
 * `TURNO_BENCH_TZ` sets the time zone of the local time shown next to UTC (the system's by default).
 */
export function runInfo({ bins = {} } = {}) {
  const started = new Date();
  const timeZone = process.env.TURNO_BENCH_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const os =
    process.platform === "darwin"
      ? `macOS ${run("sw_vers", ["-productVersion"]) ?? "?"}`
      : `${process.platform} ${run("uname", ["-r"]) ?? "?"}`;
  const builds = Object.fromEntries(
    Object.entries(bins).map(([name, bin]) => [
      name,
      { bin: relative(ROOT, bin) || bin, ...buildVersions(bin), commit: commitOf(join(dirname(bin), "..", "..")) },
    ]),
  );
  return {
    command: ["node", relative(ROOT, process.argv[1] ?? ""), ...process.argv.slice(2)].join(" "),
    startedAt: started.toISOString(),
    startedAtLocal: zonedTime(started, timeZone),
    timeZone,
    machine: {
      platform: process.platform,
      arch: process.arch,
      os,
      cpu: cpus()[0]?.model ?? "unknown",
      cores: cpus().length,
      memoryGiB: Math.round(totalmem() / 1024 ** 3),
      loadAverageAtStart: loadavg().map((x) => Math.round(x * 100) / 100),
    },
    node: process.version,
    repository: commitOf(ROOT),
    builds,
  };
}
