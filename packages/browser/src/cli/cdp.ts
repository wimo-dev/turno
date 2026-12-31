import { type ChildProcess, spawn } from "node:child_process";
import { type Io, fail, parseFlags, bool, str } from "turno-core/cli";
import { authorizeCdp } from "../cdp-consent.js";
import { type CdpEndpoint, openCdpEndpoint } from "../cdp-endpoint.js";
import { requireCdp } from "../cdp-gate.js";
import { CdpMux } from "../cdp-mux.js";
import { closeIdentityEndpoint, recordEndpoint, serveEndpointControl } from "../cdp-state.js";
import { resolveDefaults } from "../defaults.js";
import { type LaunchedBrowser, createEngine } from "../engine.js";
import { NavigationGuard } from "../policy-guard.js";
import { hostPatterns } from "../policy.js";
import { Redactor } from "../redact.js";
import { readIdentitySettings } from "../settings.js";
import { resolveTuning } from "../tuning.js";
import { parseDuration } from "../units.js";
import { upstream } from "../upstream.js";
import type { Ctx } from "./context.js";

const DEFAULT_IDLE = 15 * 60_000;
type EndReason = "signal" | "program_exited" | "closed_by_command" | "idle" | "chrome_closed" | "error";

export async function cdp(c: Ctx, args: string[], io: Io): Promise<number> {
  requireCdp(io.env);
  const split = args.indexOf("--");
  const own = split === -1 ? args : args.slice(0, split);
  const [program, ...programArgs] = split === -1 ? [] : args.slice(split + 1);
  const p = parseFlags(
    own,
    {
      yes: { type: "boolean" },
      headless: { type: "boolean" },
      idle: { type: "string" },
      json: { type: "boolean" },
      close: { type: "boolean" },
      "allow-extension-loading": { type: "boolean" },
    },
    1,
  );
  const [id] = p.positionals;
  if (!id || !c.api.identityExists(id, io.env)) return fail("CDP needs the name of an existing browser identity.");
  if (bool(p, "close")) {
    if (program || own.length !== 2) return fail("--close takes only the identity.");
    if (!(await closeIdentityEndpoint(id, io.env))) return fail("No CDP endpoint is open for this identity.");
    io.out(`Closing the CDP endpoint for "${id}".`);
    return 0;
  }
  if (!program) return fail("Pass a program after --.");
  const rawIdle = str(p, "idle");
  const idleMs = rawIdle === undefined ? DEFAULT_IDLE : rawIdle === "0" ? 0 : parseDuration(rawIdle);
  if (idleMs === undefined || !Number.isFinite(idleMs) || idleMs < 0 || idleMs > 2_147_483_647)
    return fail("--idle takes a duration such as 15m, or 0.");
  const settings = readIdentitySettings(id, io.env);
  if (settings?.attach || (settings?.engine && settings.engine !== "chrome"))
    return fail("A CDP endpoint needs a managed Chrome identity.");
  const extensions = bool(p, "allow-extension-loading");
  if (extensions && settings?.policy?.disabled?.includes("extensions"))
    return fail("The identity's policy turns off extensions.");
  await authorizeCdp(c, id, settings, bool(p, "yes"), io);
  if (extensions)
    io.err("Extension loading is enabled. The connected program can install or remove extensions in this browser.");

  const headless = bool(p, "headless");
  const proxySecrets = new Redactor();
  const started = Date.now();
  let browser: LaunchedBrowser | undefined;
  let endpoint: CdpEndpoint | undefined;
  let closeControl: (() => void) | undefined;
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let exitCode = 0;
  let reason: EndReason | undefined;
  let done!: () => void;
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });
  const stop = (why: EndReason) => {
    reason ??= why;
    done();
  };
  const onSignal = () => stop("signal");
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);
  const pinWaits: number[] = [];
  let pinLate = 0;
  const record = (type: string, detail: Record<string, unknown>) => {
    try {
      recordEndpoint(id, io.env, type, detail);
    } catch {
      io.err("Could not write the CDP activity record.");
    }
  };
  const rearm = () => {
    clearTimeout(timer);
    if (idleMs && !reason && !endpoint?.connected()) timer = setTimeout(() => stop("idle"), idleMs);
  };
  try {
    const options = { browser: "chrome", headless, userDataDir: c.api.identityDir(id, io.env) };
    const config = await upstream().tools.resolveCLIConfigForMCP(options, {});
    config.browser.launchOptions.chromiumSandbox = true;
    const tuning = resolveTuning(
      settings,
      {},
      resolveDefaults(settings, { identity: true, headless, engine: "chrome" }),
    );
    browser = await createEngine(config).launch({
      config,
      cliOptions: options,
      clientInfo: { clientName: "cdp", cwd: process.cwd() },
      identity: { id, env: io.env },
      title: "CDP",
      tuning,
      cdp: true,
      // A CDP endpoint is a start a person or a tool asked for: it takes the next exit.
      launchKind: "cdp",
      secret: (value, label) => proxySecrets.add(value, label),
    });
    if (reason) return 1;
    if (JSON.stringify(readIdentitySettings(id, io.env)) !== JSON.stringify(settings))
      return fail("The identity's settings changed during launch. Review them before opening the CDP endpoint.");
    const { context, cdp: identityCdp } = browser;
    context.browser()?.once("disconnected", () => stop("chrome_closed"));
    const patterns = hostPatterns(settings?.policy);
    if (patterns) await NavigationGuard.install(context, patterns);
    const pin = identityCdp?.pin;
    const mux = CdpMux.install(CdpMux.transportOf(context), {
      allowExtensionLoading: extensions,
      guardContexts: !!patterns,
      ...(pin ? { readyTarget: (target, signal) => CdpMux.targetReady(context, target, signal, pin) } : {}),
      onPinWait: (ms, late) => {
        if (pinWaits.length === 256) pinWaits.shift();
        pinWaits.push(ms);
        if (late) pinLate++;
      },
    });
    const downloads = CdpMux.downloadSettings(context);
    endpoint = await openCdpEndpoint({
      version: () => mux.browserCommand("Browser.getVersion"),
      attach: (deliver, closed) => mux.attach(deliver, closed),
      restore: async () => {
        if (!browser?.isOpen()) return;
        try {
          await mux.browserCommand("Browser.setDownloadBehavior", downloads);
          await identityCdp?.restorePermissions();
        } catch (error) {
          stop("error");
          throw error;
        }
      },
      onClient: (event) => {
        rearm();
        if (event.type === "connected") io.err("A CDP client connected.");
        else {
          io.err("A CDP client disconnected.");
          const { in: received, out: sent, refused, named } = event.counts;
          record("endpoint.client", { ms: event.ms, end: event.end, messages: { received, sent, refused }, named });
        }
      },
    });
    closeControl = await serveEndpointControl(
      id,
      io.env,
      {
        port: endpoint.port,
        ...(browser.pid !== undefined ? { chromePid: browser.pid } : {}),
      },
      () => stop("closed_by_command"),
    );
    if (reason) return 1;
    record("endpoint.open", { port: endpoint.port, headless, idleMs, pid: process.pid });
    if (bool(p, "json"))
      io.out(JSON.stringify({ identity: id, port: endpoint.port, pid: process.pid, chromePid: browser.pid }));
    rearm();
    child = spawn(program, programArgs, {
      env: { ...io.env, TURNO_CDP_URL: endpoint.ws, TURNO_CDP_HTTP: endpoint.http },
      stdio: "inherit",
    });
    child.once("exit", (code) => {
      exitCode = code ?? 1;
      stop("program_exited");
    });
    child.once("error", () => {
      io.err("Could not start the CDP program.");
      exitCode = 1;
      stop("error");
    });
    await finished;
    return exitCode || (reason === "error" ? 1 : 0);
  } catch (error) {
    stop("error");
    return fail(proxySecrets.text((error as Error).message));
  } finally {
    clearTimeout(timer);
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    try {
      await endpoint?.close();
    } finally {
      try {
        await browser?.close();
      } finally {
        closeControl?.();
        for (const signal of signals) process.off(signal, onSignal);
      }
    }
    if (endpoint) {
      pinWaits.sort((a, b) => a - b);
      const mid = Math.floor(pinWaits.length / 2);
      const pinMedianMs = pinWaits.length % 2 ? pinWaits[mid] : ((pinWaits[mid - 1] ?? 0) + (pinWaits[mid] ?? 0)) / 2;
      const metrics = { pinSamples: pinWaits.length, pinMedianMs, pin_late: pinLate };
      record("endpoint.close", { reason, ms: Date.now() - started, refused: endpoint.refused, ...metrics });
      if (bool(p, "json")) io.out(JSON.stringify({ identity: id, closed: true, reason, ...metrics }));
    }
  }
}
