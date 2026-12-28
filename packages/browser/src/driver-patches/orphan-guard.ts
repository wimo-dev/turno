import { spawnSync } from "node:child_process";
import { type DriverPatch, marker } from "./format.js";

const id = "orphan-guard";
const launch = "command: prepared.executable,\n          args: prepared.browserArguments,";
const spawn = "const spawnedProcess = childProcess.spawn(options.command, options.args || [], spawnOptions);";

// The shell execs Chrome in the group the driver just created. Only the watchdog keeps fd 5.
// EOF means the owner closed its end or died. The watchdog holds the group ID until cleanup.
const script = [
  "ulimit -c 0 || exit 1",
  '(while IFS= read -r line; do :; done; kill -s KILL -- "-$$") <&5 3<&- 4>&- 5<&- >/dev/null 2>&1 &',
  'exec "$@" 5<&-',
].join("\n");

export const orphanGuardPatch: DriverPatch = {
  id,
  setting: "--orphan-guard",
  reason: "Close the Chrome process group when its owner disappears.",
  edits: [
    { anchor: launch, replacement: `${marker(id)} orphanGuard: this.name() === "chromium",\n          ${launch}` },
    {
      anchor: spawn,
      replacement: `${marker(id)}
  const guarded = options.orphanGuard && (process.platform === "linux" || process.platform === "darwin");
  const spawnedProcess = guarded
    ? childProcess.spawn("/bin/sh", ["-c", ${JSON.stringify(script)}, "turno-orphan-guard",
        options.command, ...options.args], {
        ...spawnOptions, stdio: [...stdio, "pipe"]
      })
    : childProcess.spawn(options.command, options.args || [], spawnOptions);
  if (guarded && spawnedProcess.pid) {
    const owner = spawnedProcess.stdio[5];
    owner.on("error", () => owner.destroy());
    owner.unref();
    spawnedProcess.once("exit", () => owner.destroy());
  }`,
    },
  ],
};

/** Apply the Linux core limit before loading code that can read credentials. */
export function limitServerCoreDumps(env: NodeJS.ProcessEnv): void {
  if (env.TURNO_BROWSER_ORPHAN_GUARD !== "on" || process.platform !== "linux") return;
  const result = spawnSync("prlimit", ["--pid", String(process.pid), "--core=0:0"], {
    stdio: "ignore",
    timeout: 5_000,
  });
  if (result.status === 0) return;
  const reason = (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal ?? `exit ${result.status}`;
  process.stderr.write(`--orphan-guard: prlimit failed (${reason}). The server core limit was not set.\n`);
}
