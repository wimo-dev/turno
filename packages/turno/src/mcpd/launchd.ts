import { dirname, join } from "node:path";
import { ensurePrivateDir, paths } from "../core/paths.js";
import {
  MCPD_SERVICE,
  type ServiceBackend,
  ServiceError,
  type ServiceDef,
  type ServiceSpec,
  runTool,
  serviceArgs,
  serviceEnv,
  shellWord,
} from "./service.js";

export const LABEL = MCPD_SERVICE.label;

export function plistPath(env: NodeJS.ProcessEnv = process.env, def: ServiceDef = MCPD_SERVICE): string {
  return join(paths(env).home, "Library", "LaunchAgents", `${def.label}.plist`);
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function unxml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * LaunchAgent that keeps the service's command alive. mcpd is `Interactive` because it answers
 * calls the user is waiting for and starts browsers (a `Background` job gets throttled), and its
 * KeepAlive only restarts it after a failure: a clean exit (another mcpd already serves) stays down.
 * A service with a stop timeout gets that long (ExitTimeOut) between the stop signal and SIGKILL, and one
 * with killMode AbandonProcessGroup, so a stop leaves what it started running.
 */
export function plist(spec: ServiceSpec, def: ServiceDef = MCPD_SERVICE): string {
  const logs = def.logs(spec.env);
  const envXml = Object.entries(serviceEnv(spec, "launchd", def))
    .map(([k, v]) => `      <key>${xml(k)}</key>\n      <string>${xml(v)}</string>`)
    .join("\n");
  const args = serviceArgs(spec, def)
    .map((a) => `      <string>${xml(a)}</string>`)
    .join("\n");
  const keepAlive =
    def.restart === "always"
      ? "    <true/>"
      : "    <dict>\n      <key>SuccessfulExit</key>\n      <false/>\n    </dict>";
  const processType = def.processType ? `    <key>ProcessType</key>\n    <string>${def.processType}</string>\n` : "";
  const exitTimeOut =
    def.stopTimeout === undefined ? "" : `    <key>ExitTimeOut</key>\n    <integer>${def.stopTimeout}</integer>\n`;
  const abandon = def.killMode === "process" ? "    <key>AbandonProcessGroup</key>\n    <true/>\n" : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xml(def.label)}</string>
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
${keepAlive}
    <key>ThrottleInterval</key>
    <integer>10</integer>
${processType}${exitTimeOut}${abandon}    <key>StandardOutPath</key>
    <string>${xml(logs.stdout)}</string>
    <key>StandardErrorPath</key>
    <string>${xml(logs.stderr)}</string>
  </dict>
</plist>
`;
}

/** ProgramArguments of a plist written by `plist()` (or an earlier turno). */
export function plistProgram(text: string): string[] {
  const m = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  if (!m) return [];
  return [...m[1]!.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((x) => unxml(x[1]!));
}

/** The EnvironmentVariables of a plist written by `plist()`. */
export function plistEnv(text: string): Record<string, string> {
  const m = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const x of m[1]!.matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g))
    out[unxml(x[1]!)] = unxml(x[2]!);
  return out;
}

function domain(): string {
  const uid = process.getuid?.();
  if (uid === undefined) throw new ServiceError("cannot tell the user id for launchctl");
  return `gui/${uid}`;
}

const backends = new WeakMap<ServiceDef, ServiceBackend>();

/** The LaunchAgent backend of one service (the same object each time, for the same definition). */
export function launchdFor(def: ServiceDef): ServiceBackend {
  let known = backends.get(def);
  if (!known) {
    known = makeBackend(def);
    backends.set(def, known);
  }
  return known;
}

function makeBackend(def: ServiceDef): ServiceBackend {
  const target = () => `${domain()}/${def.label}`;
  const ctl = (args: string[], env: NodeJS.ProcessEnv, timeout?: number) =>
    runTool("launchctl", args, env, timeout, def.name);
  // bootout and kickstart -k wait for the job to stop, which may take its whole stop timeout.
  const stopMs = (def.stopTimeout ?? 0) * 1000 + 10_000;
  const backend: ServiceBackend = {
    kind: "launchd",
    noun: "LaunchAgent",
    def,
    file: (env) => plistPath(env, def),
    render: (spec) => plist(spec, def),
    programOf: plistProgram,
    envOf: plistEnv,
    async isLoaded(env) {
      try {
        await ctl(["print", target()], env, 5000);
        return true;
      } catch (err) {
        if (err instanceof ServiceError && /not found on PATH/.test(err.message)) throw err;
        return false;
      }
    },
    async isRunning(env) {
      try {
        return /^\s*state = running\s*$/m.test(await ctl(["print", target()], env, 5000));
      } catch {
        return false;
      }
    },
    async load(env) {
      ensurePrivateDir(dirname(def.logs(env).stdout), env);
      if (await backend.isLoaded(env)) await ctl(["bootout", target()], env, stopMs).catch(() => {});
      await ctl(["bootstrap", domain(), plistPath(env, def)], env);
    },
    async unload(env) {
      await ctl(["bootout", target()], env, stopMs);
    },
    async restart(env) {
      await ctl(["kickstart", "-k", target()], env, stopMs);
    },
    loadCommands: (env) => [
      `launchctl bootout ${target()}  (only if it is already loaded)`,
      `launchctl bootstrap ${domain()} ${shellWord(plistPath(env, def))}`,
    ],
    unloadCommands: () => [`launchctl bootout ${target()}`],
  };
  return backend;
}

export const launchd = launchdFor(MCPD_SERVICE);
