import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isValidProfileName } from "../../core/config.js";
import { type RemoteServer, loadManifest, servesProfile, variantKey } from "../../core/manifest.js";
import { NO_SECRET_STORE, type SecretStore, keychainResolver, secretStore, unlessDamaged } from "../../core/secrets.js";
// The OAuth client pulls in the MCP SDK: loaded when a login is used, not by every `turno mcp` command.
import type { LoginState } from "../../mcpd/oauth.js";
import { DRY_RUN, type FlagSpec, JSON_FLAG, bool, parseFlags, str } from "../args.js";
import { type Io, fail, noInputReason, plural } from "../io.js";
import { hasDisplay } from "../launchers.js";
import { emit, jsonOutput } from "../output.js";

/** `turno mcp login --json`. */
export const LOGIN_JSON = jsonOutput([
  "server",
  "variant",
  "issuer",
  "registration",
  "scope",
  "redirectUri",
  "expiresAt",
  "refreshToken",
  "service",
  "planned",
]);

/**
 * `turno mcp login` and `turno mcp logout`: mcpd is the OAuth client of remote
 * servers declared with `auth = "oauth"`, one login per server variant. Agents reach the server
 * through mcpd and never log in themselves.
 */

export const LOGIN_FLAGS: FlagSpec = {
  profile: { type: "string" },
  scope: { type: "string" },
  "no-browser": { type: "boolean" },
  port: { type: "string" },
  ...DRY_RUN,
  ...JSON_FLAG,
};
export const LOGOUT_FLAGS: FlagSpec = {
  profile: { type: "string" },
  all: { type: "boolean" },
  "no-revoke": { type: "boolean" },
  ...DRY_RUN,
};

/** Seams for tests: how the authorization URL reaches a browser, the HTTP client, and stdin. */
export interface OAuthDeps {
  open?: (url: string, profile: string | undefined, io: Io) => void | Promise<void>;
  fetchFn?: FetchLike;
  /** Where a pasted redirect address is read from (default process.stdin). */
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  /** Where a terminal echoes what is pasted (default process.stderr). */
  stderr?: NodeJS.WritableStream & { isTTY?: boolean };
  /** How long `logout` waits for mcpd (default LOGOUT_WAIT_MS). */
  mcpdTimeoutMs?: number;
}

/** How long `turno mcp logout` waits for mcpd, which first lets a refresh in flight finish. */
const LOGOUT_WAIT_MS = 15_000;

function oauthServer(env: NodeJS.ProcessEnv, name: string | undefined, verb: string): RemoteServer {
  if (!name) fail(`usage: turno mcp ${verb} <server> [--profile <p>]`);
  const def = loadManifest(env).servers[name];
  if (!def) fail(`no server "${name}" in mcp.toml`);
  if (def.kind !== "remote" || !def.oauth) fail(`${name} is not a remote server with auth = "oauth" in mcp.toml`);
  return def;
}

function variantFor(server: RemoteServer, profile: string | undefined): string {
  if (profile === undefined) return "default";
  if (!isValidProfileName(profile)) fail(`invalid profile name "${profile}"`);
  if (!servesProfile(server, profile))
    fail(`${server.name} is not served to profile ${profile} (profiles in mcp.toml)`);
  return variantKey(server, profile);
}

function storeOf(env: NodeJS.ProcessEnv): SecretStore {
  const store = secretStore(env);
  if (!store) fail(NO_SECRET_STORE);
  return store;
}

/** Who a variant's login serves, for messages. */
function whom(server: RemoteServer, variant: string): string {
  if (variant !== "default") return `profile ${variant}`;
  return Object.keys(server.variants).length ? "every profile without its own variant" : "every profile";
}

/** Open the URL with the system browser (the profile's Chrome for claude.ai links, like turno open). */
async function openBrowser(url: string, profile: string | undefined, io: Io): Promise<void> {
  const { openInvocation, openerEnv } = await import("./open.js");
  const inv = openInvocation(profile, url, io.env);
  // No display: the link printed above is all there is.
  if ("print" in inv) return;
  await new Promise<void>((resolve) => {
    const child = spawn(inv.command, inv.args, { stdio: "ignore", env: openerEnv(inv, io.env), detached: true });
    child.on("error", () => resolve());
    child.on("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** The port of a loopback redirect URI. */
function portOf(redirectUri: string): string {
  return new URL(redirectUri).port;
}

/** `--port`: a whole number from 1024 to 65535, as callback_port in mcp.toml. */
function portFlag(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1024 || n > 65535) fail("--port must be a port number from 1024 to 65535");
  return n;
}

type Stream = { isTTY?: boolean };

/**
 * Reads pasted redirect addresses, one per line, from a terminal or a pipe, until `submit`
 * takes one or `stop` is called. A line `submit` refuses gets its reason and another chance.
 *
 * When stdin and stderr are both terminals, readline's terminal mode: the terminal is in raw
 * mode, so a long address is not cut at the line limit of its canonical mode (1024 bytes on
 * macOS, where a longer paste waits forever for an Enter that never arrives), and readline's
 * echo goes to the screen. Ctrl-C then reaches readline as a key: the terminal is restored and
 * the process gets SIGINT as it would have; SIGTERM and SIGHUP restore it the same way. Otherwise lines as they come: a pipe has no line
 * limit, and the echo must not reach a stderr that is not a terminal (a log file under `2>`),
 * where it would write the address, code included.
 */
export function readPasted(
  input: NodeJS.ReadableStream & Stream,
  io: Io,
  submit: (text: string) => string | undefined,
  opts: { output?: NodeJS.WritableStream & Stream; interrupt?: () => void } = {},
): () => void {
  const output = opts.output ?? process.stderr;
  const terminal = Boolean(input.isTTY && output.isTTY);
  const rl = createInterface({
    input,
    crlfDelay: Number.POSITIVE_INFINITY,
    ...(terminal ? { output, terminal: true } : { terminal: false }),
  });
  let stopped = false;
  // A terminal in raw mode is put back before the process ends on SIGTERM or SIGHUP too.
  const ending: NodeJS.Signals[] = terminal ? ["SIGTERM", "SIGHUP"] : [];
  const onSignal = (signal: NodeJS.Signals) => {
    stop();
    process.kill(process.pid, signal);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const s of ending) process.removeListener(s, onSignal);
    rl.close();
  };
  for (const s of ending) process.once(s, onSignal);
  if (terminal)
    rl.on("SIGINT", () => {
      stop();
      (opts.interrupt ?? (() => process.kill(process.pid, "SIGINT")))();
    });
  rl.on("line", (line) => {
    if (stopped || !line.trim()) return;
    const why = submit(line);
    if (why === undefined) stop();
    else io.err(why);
  });
  return stop;
}

export async function login(args: string[], io: Io, deps: OAuthDeps = {}): Promise<number> {
  const flags = parseFlags(args, LOGIN_FLAGS, 1);
  const server = oauthServer(io.env, flags.positionals[0], "login");
  const profile = str(flags, "profile");
  const variant = variantFor(server, profile);
  const store = storeOf(io.env);
  const json = bool(flags, "json");
  const noBrowser = bool(flags, "no-browser");
  const callbackPort = portFlag(str(flags, "port"));
  const { login: run, OAuthFlowError } = await import("../../mcpd/oauth.js");
  const say = (line: string) => (json ? io.err(line) : io.out(line));
  // Without a display (SSH, a server) nothing can open the link either: it is printed.
  const printed = noBrowser || !hasDisplay(io.env);
  // stdin is read only for a printed link (a browser opened here comes back by itself, and a
  // script's loop keeps its input); on a terminal, only where turno may ask.
  const stdin = deps.stdin ?? process.stdin;
  const pasteOff = printed && stdin.isTTY ? noInputReason(io.env) : undefined;
  const pasting = printed && !pasteOff;
  const fixedPort = callbackPort ?? server.oauth?.callbackPort;
  try {
    const scope = str(flags, "scope");
    const result = await run({
      server,
      variant,
      store,
      resolve: keychainResolver(io.env),
      ...(scope ? { scope } : {}),
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      ...(callbackPort !== undefined ? { callbackPort } : {}),
      dryRun: bool(flags, "dry-run"),
      open: async (url, redirectUri) => {
        if (printed) {
          say(`Open this link in a browser to log in to ${server.name} (${whom(server, variant)}):`);
          say(url);
        } else {
          say(
            `Opening the browser to log in to ${server.name} (${whom(server, variant)}). If it does not open, visit:`,
          );
          say(url);
          await (deps.open ?? openBrowser)(url, profile, io);
        }
        if (pasteOff) {
          say(
            `Pasting the address here is off (${pasteOff} is set): finish in a browser that reaches ${redirectUri} on this machine, ${
              fixedPort !== undefined
                ? `for example through ssh -L ${fixedPort}:127.0.0.1:${fixedPort}.`
                : `for example through ssh -L ${portOf(redirectUri)}:127.0.0.1:${portOf(redirectUri)} while this waits. Without --port the port is the one an earlier login registered when it is free, else a free one, so it can differ next time; --port <n> keeps it.`
            }`,
          );
        } else if (pasting) {
          say(
            "Open it on any machine. If its browser ends on a page that cannot load, copy that page's address, paste it here and press Enter.",
          );
        }
        say("Waiting for the browser (Ctrl-C cancels)...");
      },
      ...(pasting
        ? {
            paste: (submit: (text: string) => string | undefined) =>
              readPasted(stdin, io, submit, deps.stderr ? { output: deps.stderr } : {}),
          }
        : {}),
    });
    if (json) {
      if (!result.planned) {
        const note = await loginNote(io.env, server.name, variant);
        if (note) io.err(note);
      }
      emit(io, flags, LOGIN_JSON, { server: server.name, variant, ...result });
      return 0;
    }
    if (result.planned) {
      io.out(`would log in to ${server.name} (${whom(server, variant)}) through ${result.issuer}`);
      io.out(
        `  client: ${result.registration === "dynamic" ? "dynamic client registration" : result.registration === "metadata-document" ? "client ID metadata document" : "pre-registered client_id"}`,
      );
      io.out(`  scope: ${result.scope ?? "(none requested)"}`);
      io.out(`  tokens would go to the ${store.label} as ${result.service}`);
      return 0;
    }
    io.out(`Logged in to ${server.name} for ${whom(server, variant)} through ${result.issuer}.`);
    io.out(
      `The tokens are in the ${store.label} as ${result.service}; mcpd refreshes them, and agents reach ${server.name} through mcpd.`,
    );
    if (!result.refreshToken) io.out(`The server gave no refresh token: log in again when the access token expires.`);
    const note = await loginNote(io.env, server.name, variant);
    if (note) io.out(note);
    return 0;
  } catch (err) {
    if (err instanceof OAuthFlowError) fail(`login to ${server.name} failed: ${err.message}`);
    throw err;
  }
}

export async function logout(args: string[], io: Io, deps: OAuthDeps = {}): Promise<number> {
  const flags = parseFlags(args, LOGOUT_FLAGS, 1);
  const server = oauthServer(io.env, flags.positionals[0], "logout");
  const all = bool(flags, "all");
  if (all && str(flags, "profile") !== undefined) fail("use --all or --profile, not both");
  const variants = all ? ["default", ...Object.keys(server.variants)] : [variantFor(server, str(flags, "profile"))];
  const store = storeOf(io.env);
  const dry = bool(flags, "dry-run");
  const noRevoke = bool(flags, "no-revoke");
  const { oauthService, parseRecord, revoke } = await import("../../mcpd/oauth.js");
  // mcpd first: it lets a refresh in flight finish (its tokens are then in the store, read
  // below), stops using these logins, and revokes tokens it holds that the store does not have.
  const first = dry ? undefined : await askMcpdLogout(io.env, server.name, variants, !noRevoke, deps.mcpdTimeoutMs);
  const removed: string[] = [];
  for (const variant of variants) {
    const service = oauthService(server.name, variant);
    // An item that cannot be read (damaged Keychain parts) is still removed, without a revoke.
    const rec = parseRecord(await store.get(service).catch(unlessDamaged));
    const label = `${server.name} (${whom(server, variant)})`;
    if (!rec && !(await store.has(service))) {
      io.out(`${label}: not logged in`);
      continue;
    }
    if (dry) {
      io.out(
        `would remove ${service} from the ${store.label}${rec?.tokens && !noRevoke ? ` and revoke the token at ${rec.issuer}` : ""}`,
      );
      continue;
    }
    let revoked = "";
    if (rec?.tokens && !noRevoke) {
      const why = await revoke(server, rec, keychainResolver(io.env), deps.fetchFn);
      revoked = why ? `; could not revoke it at ${rec.issuer} (${why})` : `; revoked it at ${rec.issuer}`;
    }
    await store.remove(service);
    removed.push(variant);
    io.out(`Logged out of ${label}: removed ${service} from the ${store.label}${revoked}.`);
  }
  if (!first) return 0;
  let said = first;
  // An mcpd from 0.6 and older only forgets its copy: tell it again now that the item is gone.
  if (first.again && removed.length)
    said = await askMcpdLogout(io.env, server.name, removed, false, deps.mcpdTimeoutMs);
  if (removed.length || said.revoked) io.out(said.line);
  return 0;
}

/** What `turno mcp logout` prints about mcpd, and whether an older mcpd needs telling again. */
interface McpdLogout {
  line: string;
  /** Tokens mcpd held that the store did not have, revoked. */
  revoked: number;
  again: boolean;
}

/** `POST /logout/<server>`: see Gateway.handleLogout. */
async function askMcpdLogout(
  env: NodeJS.ProcessEnv,
  server: string,
  variants: string[],
  revoke: boolean,
  timeoutMs = LOGOUT_WAIT_MS,
): Promise<McpdLogout> {
  const { mcpdAsk } = await import("./mcp.js");
  const query = [...variants.map((v) => `variant=${encodeURIComponent(v)}`), ...(revoke ? ["revoke=1"] : [])].join("&");
  const r = await mcpdAsk(env, "POST", `/logout/${encodeURIComponent(server)}?${query}`, timeoutMs);
  const later = "stops using the old token within a minute (now: turno mcp daemon restart)";
  if ("miss" in r) {
    const line =
      r.miss === "down"
        ? "mcpd is not running; it reads the secret store when it starts."
        : r.miss === "unverified"
          ? `mcpd was not told: the process on its port did not prove it is your mcpd (see above); if yours runs, it ${later}.`
          : r.miss === "timeout"
            ? `mcpd did not answer within ${timeoutMs % 1000 === 0 ? `${timeoutMs / 1000} s` : `${timeoutMs} ms`}; it ${later}.`
            : `could not reach mcpd (${r.message}); it ${later}.`;
    return { line, revoked: 0, again: false };
  }
  if (r.status !== 200) return { line: `mcpd ${later}.`, revoked: 0, again: false };
  const body = (r.body ?? {}) as { revoked?: unknown; failed?: unknown };
  // An mcpd from 0.6 and older has no count in its answer.
  if (typeof body.revoked !== "number") return { line: "mcpd stopped using the old token.", revoked: 0, again: true };
  const failed = Array.isArray(body.failed) ? body.failed.map(String) : [];
  const parts = ["mcpd stopped using the old token"];
  if (body.revoked) parts.push(`revoked ${plural(body.revoked, "token")} it held that the secret store did not have`);
  if (failed.length) parts.push(`could not revoke ${plural(failed.length, "token")} it held (${failed.join("; ")})`);
  return { line: `${parts.join("; ")}.`, revoked: body.revoked, again: false };
}

/** Tell a running mcpd that a new login is in the store; what to print about it, if anything. */
async function loginNote(env: NodeJS.ProcessEnv, server: string, variant: string): Promise<string | undefined> {
  const { mcpdAsk } = await import("./mcp.js");
  const r = await mcpdAsk(env, "POST", `/login/${encodeURIComponent(server)}?variant=${encodeURIComponent(variant)}`);
  if ("miss" in r && r.miss === "down") return undefined;
  if (!("miss" in r) && r.status === 200) return "mcpd uses the new login from the next call.";
  // An mcpd from 0.6 and older has no /login.
  return "A running mcpd picks the new login up within a minute (now: turno mcp daemon restart).";
}

export interface LoginRow {
  server: string;
  variant: string;
  state: LoginState;
  expiresAt?: number;
  refresh?: boolean;
}

/** Variants whose login is needed: "default" when some served profile has no variant of its own. */
export function loginVariants(server: RemoteServer): string[] {
  const own = Object.keys(server.variants);
  const needsDefault = server.profiles.includes("*") || server.profiles.some((p) => !server.variants[p]);
  return [...(needsDefault ? ["default"] : []), ...own];
}

/** The login state of every OAuth server variant (reads the secret store, never prints a token). */
export async function oauthLogins(env: NodeJS.ProcessEnv): Promise<LoginRow[]> {
  const servers = Object.values(loadManifest(env).servers).filter(
    (s): s is RemoteServer => s.kind === "remote" && s.oauth !== undefined,
  );
  if (!servers.length) return [];
  const { loginState } = await import("../../mcpd/oauth.js");
  const store = secretStore(env);
  const rows: LoginRow[] = [];
  for (const s of servers) {
    for (const variant of loginVariants(s))
      rows.push({ server: s.name, variant, ...(await loginState(store, s.name, variant)) });
  }
  return rows;
}

/** One short phrase per state, with the command that fixes it. */
export function describeLogin(r: LoginRow): string {
  const who = r.variant === "default" ? "" : ` --profile ${r.variant}`;
  switch (r.state) {
    case "logged in":
      return "logged in";
    case "expired":
      return "logged in (token refreshes on next use)";
    case "unknown":
      return "unknown (no secret store)";
    default:
      return `${r.state}: turno mcp login ${r.server}${who}`;
  }
}
