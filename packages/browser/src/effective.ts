import type { PressureLevel } from "turno-core/memory";
import { resolveActFallback } from "./act-chain.js";
import { captchaKeyOf } from "./captcha.js";
import { type EffectiveSettings, resolveDefaults, systemLocale } from "./defaults.js";
import { type Presented, exitReport } from "./exit-geo.js";
import { extractEngine, webkitProfileRefused } from "./argv.js";
import type { ServedIdentity } from "./doctor.js";
import { engineChoice } from "./engine.js";
import { readDetectedHealth } from "./health-detect.js";
import { type IdentitySettings, readIdentitySettings, systemTimezone } from "./settings.js";
import { describeSystemProxy, systemProxy } from "./system-proxy.js";
import { vaultSummary } from "./vault.js";
import { lastExit } from "./exits.js";

export interface EffectiveOptions {
  env?: NodeJS.ProcessEnv;
  /** The memory pressure now, when the caller read it; without it `resources` says it is decided at launch. */
  pressure?: PressureLevel;
  /** Whether the server runs headless, when the caller knows it (a running server does). */
  headless?: boolean;
  /** Reads the system's proxy (tests give their own). */
  systemProxy?: () => ReturnType<typeof systemProxy>;
}

/**
 * The effective settings of an identity as `show`, `status` and `doctor` report them: identity.json
 * and, for each key it leaves out, the default with where it comes from. Without a server there
 * is no launch, so what depends on it (headless, the live view of that server) is reported as
 * the rule that decides it. A broken identity.json counts as empty here: `show` reports the
 * problem itself. The engine is identity.json's too: a server started with `--attach` (or
 * `--engine`) alone runs in that mode, which these settings do not show (the docs say so).
 */
export function effectiveSettings(id: string, options: EffectiveOptions = {}): EffectiveSettings {
  const env = options.env ?? process.env;
  let settings: ReturnType<typeof readIdentitySettings>;
  try {
    settings = readIdentitySettings(id, env);
  } catch {
    settings = undefined;
  }
  let engine = "chrome";
  try {
    const kind = engineChoice({}, settings, env).kind;
    engine = kind === "default" ? "chrome" : kind;
  } catch {
    /* an engine setting that does not resolve: reported by show and doctor */
  }
  const vault = vaultSummary(id, env);
  const detectedHealth = readDetectedHealth(id, env);
  const locale = systemLocale(env);
  // Only read when it can apply: an identity proxy (or `false`) and other engines do not need it.
  const proxyApplies = settings?.proxy === undefined && engine === "chrome";
  const system = proxyApplies
    ? ((options.systemProxy ?? (() => systemProxy(process.platform, env)))() ?? null)
    : undefined;
  return resolveDefaults(settings, {
    actFallback: resolveActFallback(env),
    captchaKey: captchaKeyOf(env),
    identity: true,
    engine,
    ...(options.headless === undefined ? {} : { headless: options.headless }),
    ...(options.pressure ? { pressure: options.pressure } : {}),
    ...(settings?.policy ? { policy: settings.policy } : {}),
    ...(locale ? { systemLocale: locale } : {}),
    ...(detectedHealth ? { detectedHealth } : {}),
    ...(vault?.chosen ? { vaultSubmit: vault.submit } : {}),
    ...(system !== undefined ? { systemProxy: system } : {}),
  });
}

/**
 * The engines an identity starts on, as a launch picks them. An mcp.toml server of it starts it
 * from its own `--engine` or `--attach` and its own environment (mcpd passes a server only a few
 * basic variables of its own, never TURNO_BROWSER_*), else identity.json `engine`; a WebKit start
 * that `buildArgv` refuses (no `--isolated`, or a `--user-data-dir`) does not count. The command's
 * `env` starts it too (`do`, `background start` and `login` run it from there, as
 * `effectiveSettings` reads it), except WebKit next to mcp.toml servers: those commands never pass
 * `--isolated`, so that start is refused. A choice that does not resolve is left out: `show` and
 * `doctor` report it.
 */
export function launchEngines(
  settings: IdentitySettings | undefined,
  env: NodeJS.ProcessEnv,
  served: readonly Pick<ServedIdentity, "args" | "env">[] = [],
): string[] {
  const engines = new Set<string>();
  // `webkit`: whether a WebKit choice counts as is ("yes"), never ("no"), or as buildArgv allows it.
  const pick = (args: readonly string[], startEnv: NodeJS.ProcessEnv, webkit: "yes" | "no" | "checked") => {
    try {
      const { engineFlags, rest } = extractEngine([...args]);
      const kind = engineChoice(engineFlags ?? {}, settings, startEnv).kind;
      const engine = kind === "default" ? "chrome" : kind;
      if (
        engine === "webkit" &&
        (webkit === "no" || (webkit === "checked" && webkitProfileRefused(rest, startEnv, true)))
      )
        return;
      engines.add(engine);
    } catch {
      /* reported by show and doctor */
    }
  };
  // Without mcp.toml servers the command's own start is the one to report, WebKit included.
  pick([], env, served.length ? "no" : "yes");
  for (const v of served) pick(v.args ?? [], { ...v.env }, "checked");
  return [...engines];
}

/** The proxy an identity's traffic goes through, as `show` and `status` report it; undefined: none. */
export function proxyInUse(
  settings: IdentitySettings | undefined,
  effective: EffectiveSettings,
  env: NodeJS.ProcessEnv = process.env,
  read: () => ReturnType<typeof systemProxy> = () => systemProxy(process.platform, env),
  id?: string,
): { server?: string; system?: string; egress?: { rotation: string; rows: string[]; lastUsed?: string } } | undefined {
  // An `egress` rotation outranks the single proxy, and reports itself: the rotation, its rows and
  // the exit the last launch chose, never the exit's server or its credentials.
  if (settings?.egress) {
    const last = id ? lastExit(id, env) : undefined;
    return {
      egress: {
        rotation: settings.egress.rotation,
        rows: settings.egress.rows,
        ...(last ? { lastUsed: last } : {}),
      },
    };
  }
  if (settings?.proxy) return { server: settings.proxy.server };
  if (effective.proxy.origin.from !== "auto" || effective.proxy.value !== true) return undefined;
  const sys = read();
  return sys ? { ...(sys.server ? { server: sys.server } : {}), system: describeSystemProxy(sys) } : undefined;
}

/** What the identity presents for the exit check: its time zone, locale and set point. */
export function presentedOf(settings: IdentitySettings | undefined, locale: string | undefined): Presented {
  const point = typeof settings?.geolocation === "object" ? settings.geolocation : undefined;
  return {
    timezone: settings?.timezone ?? systemTimezone(),
    ...(locale ? { locale } : {}),
    ...(point ? { geolocation: { latitude: point.latitude, longitude: point.longitude } } : {}),
  };
}

/** What the last exit lookup through the identity's proxy found wrong (no lookup is made here). */
export function exitProblems(
  id: string,
  settings: IdentitySettings | undefined,
  effective: EffectiveSettings,
  server: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return exitFindings(id, settings, effective, server, env).map((f) => f.text);
}

/** `exitProblems`' lines, each with the `set` option that answers it. */
export function exitFindings(
  id: string,
  settings: IdentitySettings | undefined,
  effective: EffectiveSettings,
  server: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { text: string; set?: string }[] {
  if (!server) return [];
  const locale = typeof effective.locale.value === "string" ? effective.locale.value : settings?.languages?.[0];
  return exitReport(id, env, server, presentedOf(settings, locale))?.findings ?? [];
}
