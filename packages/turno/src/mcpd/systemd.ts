import { join } from "node:path";
import { paths } from "../core/paths.js";
import {
  MCPD_SERVICE,
  type ServiceBackend,
  type ServiceDef,
  type ServiceSpec,
  runTool,
  serviceArgs,
  serviceEnv,
} from "./service.js";

export const UNIT = MCPD_SERVICE.unit;

export function unitPath(env: NodeJS.ProcessEnv = process.env, def: ServiceDef = MCPD_SERVICE): string {
  const base = env.XDG_CONFIG_HOME || join(paths(env).home, ".config");
  return join(base, "systemd", "user", def.unit);
}

/** One word of ExecStart or Environment, quoted for systemd: specifiers and variables are escaped. */
function quote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

function unquote(s: string): string {
  return s
    .replace(/\$\$/g, "$")
    .replace(/%%/g, "%")
    .replace(/\\(["\\])/g, "$1");
}

/**
 * `systemd --user` unit that keeps the service's command alive. mcpd has Restart=on-failure: a
 * clean exit (another mcpd already serves) is not restarted, a crash is. A service with a stop
 * timeout gets TimeoutStopSec of that many seconds between the stop signal and SIGKILL, and one
 * with killMode KillMode=process, so a stop leaves what it started running.
 */
export function unit(spec: ServiceSpec, def: ServiceDef = MCPD_SERVICE): string {
  const env = Object.entries(serviceEnv(spec, "systemd", def))
    .map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`)
    .join("\n");
  const timeout =
    (def.stopTimeout === undefined ? "" : `TimeoutStopSec=${def.stopTimeout}\n`) +
    (def.killMode ? `KillMode=${def.killMode}\n` : "");
  return `[Unit]
Description=${def.description}
Documentation=https://github.com/wimo-dev/turno-browser

[Service]
Type=simple
ExecStart=${serviceArgs(spec, def).map(quote).join(" ")}
${env}
Restart=${def.restart === "always" ? "always" : "on-failure"}
RestartSec=5
${timeout}
[Install]
WantedBy=default.target
`;
}

/** The ExecStart words of a unit written by `unit()`. */
export function unitProgram(text: string): string[] {
  const line = /^ExecStart=(.*)$/m.exec(text)?.[1];
  if (!line) return [];
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? unquote(m[1]) : m[2]!));
}

/** The Environment= lines of a unit written by `unit()`. */
export function unitEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/^Environment=(.*)$/gm)) {
    const raw = m[1]!.trim();
    const pair = raw.startsWith('"') && raw.endsWith('"') ? unquote(raw.slice(1, -1)) : raw;
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

const backends = new WeakMap<ServiceDef, ServiceBackend>();

/** The systemd user unit backend of one service (the same object each time, for the same definition). */
export function systemdFor(def: ServiceDef): ServiceBackend {
  let known = backends.get(def);
  if (!known) {
    known = makeBackend(def);
    backends.set(def, known);
  }
  return known;
}

function makeBackend(def: ServiceDef): ServiceBackend {
  const ctl = (env: NodeJS.ProcessEnv, timeout: number | undefined, ...args: string[]) =>
    runTool("systemctl", ["--user", ...args], env, timeout, def.name);
  // Stopping waits for the unit to end, which may take its whole stop timeout.
  const stopMs = (def.stopTimeout ?? 0) * 1000 + 10_000;
  return {
    kind: "systemd",
    noun: "systemd user unit",
    def,
    file: (env) => unitPath(env, def),
    render: (spec) => unit(spec, def),
    programOf: unitProgram,
    envOf: unitEnv,
    async isLoaded(env) {
      try {
        await ctl(env, undefined, "is-enabled", "--quiet", def.unit);
        return true;
      } catch {
        try {
          await ctl(env, undefined, "is-active", "--quiet", def.unit);
          return true;
        } catch {
          return false;
        }
      }
    },
    async isRunning(env) {
      try {
        await ctl(env, 5000, "is-active", "--quiet", def.unit);
        return true;
      } catch {
        return false;
      }
    },
    async isStopping(env) {
      try {
        return (await ctl(env, 5000, "show", "-p", "ActiveState", "--value", def.unit)).trim() === "deactivating";
      } catch {
        return false;
      }
    },
    async load(env) {
      await ctl(env, undefined, "daemon-reload");
      await ctl(env, undefined, "enable", def.unit);
      await ctl(env, stopMs, "restart", def.unit);
    },
    async unload(env) {
      await ctl(env, stopMs, "disable", "--now", def.unit);
    },
    async restart(env) {
      await ctl(env, stopMs, "restart", def.unit);
    },
    loadCommands: () => [
      "systemctl --user daemon-reload",
      `systemctl --user enable ${def.unit}`,
      `systemctl --user restart ${def.unit}`,
    ],
    unloadCommands: () => [`systemctl --user disable --now ${def.unit}`],
  };
}

export const systemd = systemdFor(MCPD_SERVICE);
