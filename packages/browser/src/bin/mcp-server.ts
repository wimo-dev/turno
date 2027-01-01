import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { splitArgs } from "../arg-separator.js";
import { type BuiltArgv, buildArgv, extractProfilePermissions, extractVerifyFlows } from "../argv.js";
import { CURSOR_DEPRECATED } from "../presence.js";
import { type BackgroundFlags, extractBackground, serveBackground, sharingOf } from "../background.js";
import { takeCompact } from "../compact-output.js";
import { extractConnect, runConnect } from "../connect.js";
import { engineChoice } from "../engine.js";
import { lightpandaCookieJar, sweepOrphanLightpandas } from "../engine-lightpanda.js";
import { runHost } from "../host.js";
import { COVER_OFF_LINE, captureCoverSetting, strictCapturesSetting } from "../capture-mask.js";
import { fastActionsSetting } from "../fast-actions.js";
import { nearestSetting } from "../nearest.js";
import { changeWaitsSetting } from "../step-wait.js";
import { VERIFY_FLOWS_ENV } from "../verify-flow.js";
import { PROFILE_PERMISSIONS_ENV } from "../profile-permissions.js";
import { relaySetting } from "../relay.js";
import { watchStdinCalls } from "../last-used.js";
import { installShutdownGuard, sweepOrphan } from "../lifecycle.js";
import { namesFor, useNames } from "../names.js";
import { readIdentitySettings } from "../settings.js";
import { backgroundIdleMs } from "../tuning.js";
import {
  XVFB_INSTALL_HINT,
  findXvfb,
  startVirtualDisplay,
  sweepOrphanXvfbs,
  virtualDisplaySkip,
  virtualDisplayMode,
} from "../virtual-display.js";

/**
 * turno-browser-mcp [--identity <id>] [playwright-mcp flags]
 *
 * Serves the Playwright MCP tools of patchright-core from turno's own MCP host, with
 * turno's defaults and lifecycle: a generated config that closes an idle Chrome, a sweep of a
 * Chrome an earlier run left behind on the same profile, and a deadline on shutdown. With
 * `--identity`, the identity module: identity.json applied at launch,
 * a runtime lock while Chrome runs, the session health check and the reputation log.
 * Speaks MCP over stdio; `--port` with `--identity` needs `--allow-http-identity`; `--background`
 * serves the identity to the shell from a private socket (`background.ts`).
 */

const HELP = `turno-browser-mcp: a browser MCP server that drives your installed Chrome, with one
persistent profile per identity (turno-browser add <id>).

Which browser: the identity's identity.json browser (chrome, edge, brave, chromium,
chrome-for-testing or a path; turno-browser set <id> --browser), else Google Chrome. The
Playwright MCP flags --browser and --executable-path win over identity.json for this server.

  --compact-output auto|on|off
                           short plain text, auto for agents outside a terminal
                           (TURNO_BROWSER_COMPACT, default off)
  --identity <id>          use the identity's saved profile (every agent session at once, each
                           in its own tabs, unless the identity's "sharing" is "session" or it
                           attaches to your Chrome)
  --allow-http-identity    allow --port or --host together with --identity; the server then
                           binds to 127.0.0.1 only. Any local process can use that browser.
  --profile-permissions <on|off>
                           warn about shared or differently owned identity folders and vault
                           files before launch. Off by default. Also TURNO_BROWSER_PROFILE_PERMISSIONS=on.

  TURNO_BROWSER_IDLE=15m   close Chrome after this long without a tool call (headed too); the
                           next call opens it again with the same profile. "0" keeps it open.
                           --idle-timeout <ms> and a --config of your own take precedence.
  TURNO_BROWSER_MAX_BROWSERS=<n>
                           run at most n browsers at once on this machine, across servers; a
                           launch past it waits until one closes, first come first served, and
                           says which browsers run (on stderr and as the call's progress).
                           It wins over turno-browser host set --max-browsers.
  TURNO_BROWSER_CALL_TIMEOUT=90s
                           answer a tool call that has not finished after this long with what
                           is still pending (a dialog the page shows, say), and go on serving.
                           Tools that wait by design (a person, a model, browser_wait_for) are
                           not limited. "0" turns the limit off.
  TURNO_BROWSER_SCRIPT_TIMEOUT=10m
                           the same for browser_evaluate, browser_evaluate_page and
                           browser_run_code_unsafe, whose scripts may take long on purpose (a
                           bulk fetch, a download); the checks before and after the script have
                           the call limit.
  TURNO_BROWSER_SNAPSHOT=full|compact
                           full: page snapshots as Playwright writes them, not compacted;
                           compact: no changes on an action's result (default: compact, a
                           table of contents for a long page, and an action that stays on the
                           page answers with what changed; browser_read reads a part, or the
                           whole page with full: true)
  TURNO_BROWSER_FAST_ACTIONS=on
                           the same as --fast-actions on (the flag wins)
  TURNO_BROWSER_NEAREST=on
                           the same as --nearest on (the flag wins)
  TURNO_BROWSER_CHANGE_WAITS=on
                           the same as --change-waits on (the flag wins)
  TURNO_BROWSER_STRICT_CAPTURES=on
                           the same as --strict-captures on (the flag wins)
  TURNO_BROWSER_CAPTURE_COVER=off
                           the same as --capture-cover off (the flag wins)
  TURNO_BROWSER_PAGE_SCRIPTS=on
                           also list browser_evaluate_page, which runs a function in the
                           page's own context (its globals and functions), where
                           browser_evaluate runs isolated; the page can see it (default: off)

Tabs (these flags win over the identity's identity.json):
  --max-tabs <n>           most pages open at once, the least recently used closes past it
                           (default 8; 0: no cap)
  --popups <close|keep>    close popups that open while no tool call runs (default close)
  --park-after <duration>  park a page unused this long on about:blank; it loads again on its
                           next use (default 5m; 0: never)
  --close-after <duration> close a page unused this long (default 15m; 0: never)
  --background-throttling  let Chrome slow down tabs that are not in front (default: on in a
                           headless Chrome without the live view, off otherwise); the agent's
                           tab is brought to the front before each call
  --sharing <session|tabs> "tabs" (default): several agent sessions use the browser at once,
                           each in its own tabs, which it locks (mcp.toml then needs
                           exclusive = false for this server); "session": one at a time (the
                           default with --attach)
  --resources <normal|low|auto>
                           auto (default): low while the system reports memory pressure at
                           launch. low: the preset for a machine short of memory: at most 2 tabs,
                           pages parked after 2m, Chrome closed after 5m without a call (unless
                           TURNO_BROWSER_IDLE says otherwise), the background server gone after
                           5m, and a note in tool results while memory is low. The flags
                           above still win over it

Input (wins over the identity's identity.json):
  --humanize <level>       auto (default), off, light, full or adaptive: the pointer travels a
                           curve to a point inside the target, keys are typed with human delays;
                           full adds overshoot, reading pauses and wheel scrolling; adaptive is
                           light, and full on a site that showed a challenge page; auto is off
                           on localhost and for reading, light to act, and full on sign-in,
                           payment and support pages and on challenged sites
  --presence <auto|visual|balanced|fast|off>
                           how the agent shows itself. off (default): the page stays
                           untouched; while a window is shown, or someone has the live view
                           or the side panel open, Chrome highlights what the agent acts on
                           and shows its clicks. auto: the same for now. balanced:
                           Chrome's highlight, with light around the window's edge in the
                           identity's colors and a notch, drawn as elements in the page that
                           its scripts can see. visual: a named arrow, a ring, click ripples,
                           the edge light and a notch, drawn the same way.
                           fast: nothing drawn
  --cursor <auto|on|off>   deprecated: use --presence (on is visual, off is fast, auto is auto)

Process lifetime:
  --orphan-guard <on|off>  clean up launched Chrome if the server dies (Linux and macOS),
                           and limit Chrome core dumps on both. On Linux, prlimit also sets
                           the server limit when available. Off by default. Also
                           TURNO_BROWSER_ORPHAN_GUARD=on. Windows beta uses the existing cleanup.

Network:
  --block-private <on|off> refuse requests to private, loopback and link-local addresses
                           after resolution for HTTP(S), WebSocket and subresources through
                           the proxy. Chrome launched by this server only. Speculative DNS
                           and WebRTC or UDP outside the proxy are outside this check.
                           Chrome disables QUIC and limits direct WebRTC UDP while enabled.
                           The local SOCKS listener takes no authentication. It relays only
                           to public addresses already reachable by local processes or to
                           permitted loopback destinations.
                           Off by default. Also TURNO_BROWSER_BLOCK_PRIVATE=on.
  --allow-local <host:port> allow an exact destination that resolves only to loopback.
                           Repeat for each destination. The server's own listeners are allowed.

Results:
  --verify-flows <on|off>  on: check read-only steps once when a named or taught flow is
                           saved. The save result marks missing and unverified steps.
                           Off by default. Also TURNO_BROWSER_VERIFY_FLOWS=on.
  --fast-actions <on|off>  combine target reads before actions (default off)
  --relay <on|off>         relay person-step notices and limited replies through your ntfy server
                           (default: off, also TURNO_BROWSER_RELAY=on; the flag wins)
  --nearest <on|off>       on: an error for a target that is not on the page (a stale ref, a
                           selector that matches nothing) also lists up to 3 elements of the
                           page now with a similar role and name, each with its ref. Costs one
                           page snapshot of at most 500 ms on that error only; names come from
                           the snapshot, never what a field holds (default: off)
  --strict-captures <on|off>
                           on: no screenshot or PDF of a tab a vault value or a typed secret
                           went into, while it shows that origin; another origin releases it.
                           Either way, a screenshot covers each field with a password, a
                           one-time code, a card number, a secret or a vault value (default: off)
  --capture-cover <on|off> off: screenshots show every field as the page shows it, a password,
                           a one-time code, a card number, a secret and a vault value included;
                           --strict-captures still applies (default: on)

Person steps:
  --change-waits <on|off>  on: a person step (browser_request_human, a passkey prompt) waits
                           for a change the page reports (a click, a changed field, Done, a
                           navigation; with until.selector, a change to the DOM or its open
                           shadow roots) instead of reading the page every 150 ms. It still
                           reads it once a second, and for a step with until.selector every
                           150 ms on a page with open shadow roots: a style that shows an
                           element without a DOM change is seen then (default: off)

Engines (these flags win over the identity's identity.json; all off by default):
  --engine lightpanda      read mode: Lightpanda instead of Chrome, for reading pages
                           (navigate, snapshot, find, click a link, evaluate); other tools are
                           refused. Needs lightpanda on PATH or TURNO_LIGHTPANDA_PATH
  --engine camoufox        Camoufox (a Firefox build) instead of Chrome, with its own profile;
                           off by default. Needs Camoufox and
                           playwright-core (turno-browser doctor says how); never downloaded
  --engine webkit          WebKit with an ephemeral context; external driver and browser required
                           (turno-browser doctor checks them). Use --isolated with an identity.
                           TURNO_BROWSER_WEBKIT=on selects it when no engine is specified
  --engine chrome          the default; turns off an identity's other engine or attach mode
  --attach <target>        connect to a Chrome you already have open instead of launching
                           one: "auto" (your default Chrome profile, after you turn on remote
                           debugging at chrome://inspect/#remote-debugging), a Chrome user
                           data dir, or a loopback endpoint. The agent sees every window of
                           that profile; turno closes only the tabs it opened

Live view (on by default with an identity; identity.json "live": {"enabled": false} turns it off):
  --live                   serve a view of the agent's tab on 127.0.0.1 (turno-browser live
                           <id> opens it) and let you pause the agent to take the controls
  --live-wait <duration>   how long a call waits while you have the agent paused (default 2m,
                           "5s" to "30m"); then it fails and tells the agent you still have it

Display (Linux without a desktop):
  --virtual-display        where DISPLAY and WAYLAND_DISPLAY are unset and the server is not
                           --headless, start an Xvfb of this server's own for a headed Chrome
                           (some sites refuse a headless one), and stop it when the server
                           exits; also TURNO_BROWSER_VIRTUAL_DISPLAY=on. Needs Xvfb (or
                           TURNO_XVFB_PATH); turno-browser doctor checks it. The default
                           (auto) does the same where Xvfb is installed; off: never

Driver patches (each off by default; doctor and show list the ones on):
  --role-prefilter <on|off>
                           role queries with a name (getByRole, role= selectors) skip the
                           elements whose names cannot match before computing those names;
                           also TURNO_BROWSER_ROLE_PREFILTER=on. Content that a browser
                           extension adds before or after an element with a style sheet of
                           its own is not seen, so a query naming that content can miss the
                           element. Only this server's
                           driver is patched; a program that imports turno-browser runs it
                           as shipped
  --cbor-pipe <on|off>     the protocol on Chrome's launch pipe in Chrome's own CBOR form
                           instead of JSON, which Chrome converts every message to and from;
                           also TURNO_BROWSER_CBOR_PIPE=on. Google Chrome, Chrome for Testing
                           and Chromium only, from the first major it was checked with; any
                           other browser or an older one keeps JSON, with one line saying
                           why, and attach mode keeps JSON. A browser that does not answer in
                           CBOR stops the launch, with a line naming this setting

Background server (for shell use without turno; turno-browser do starts it):
  --background             serve the identity over MCP streamable HTTP on a Unix socket in a
                           folder only you can enter (<state>/browser/identities/<id>/background),
                           or on 127.0.0.1 with a per-server token in a file only you can read
                           where a socket cannot be used. Writes server.json there while it runs.
                           Needs --identity; --port and --host do not apply
  --background-idle <duration>
                           exit after this long without a request (default 15m; "0" never);
                           also TURNO_BROWSER_BACKGROUND_IDLE. Chrome closes first
  --connect <id>           a stdio MCP server that relays every call to the identity's background
                           server, starting it when none runs (and again after it exits on its
                           idle timeout): an agent that speaks only stdio shares the browser
                           turno-browser do uses, and the browser (with its session cookies)
                           outlives the agent. Takes --headless and --background-idle <duration>
                           for a server it starts; a running server keeps its own. Each bridge is
                           one session, ended when it exits
  While the background server of an identity runs, it alone drives the identity's browser: a
  stdio server of that identity (an agent's, or mcpd's) answers each call that needs the browser
  with an error that names the background server, and the background server does not start while
  another process has the identity's Chrome open. Stop it with turno-browser background stop <id>
  (or kill <pid>); turno-browser background shows which run.

Examples:
  turno-browser-mcp --identity work
  turno-browser-mcp --identity work --max-tabs 4 --park-after 2m
  turno-browser-mcp --identity work --humanize light
  turno-browser-mcp --headless --popups keep
  turno-browser-mcp --engine lightpanda
  turno-browser-mcp --attach auto
  turno-browser-mcp --identity work --live
  turno-browser-mcp --identity work --background --background-idle 30m
  turno-browser-mcp --identity work --virtual-display
  turno-browser-mcp --connect work --headless

Every other flag is a Playwright MCP flag:
`;

// Started by turno: its messages name commands the way turno types them.
useNames(namesFor(process.env));

let compact: boolean;
let argv: string[];
try {
  const parsed = takeCompact(process.argv.slice(2), process.env, Boolean(process.stdout.isTTY));
  compact = parsed.compact;
  argv = parsed.argv;
} catch (error) {
  process.stderr.write(`turno-browser-mcp: ${(error as Error).message}\n`);
  process.exit(2);
}
const [options] = splitArgs(argv);
const help = options.includes("--help") || options.includes("-h");
if (help) {
  const text = compact
    ? HELP.split("\n")
        .map((line) => line.trim().replace(/ +/g, " "))
        .filter(Boolean)
        .join("\n")
    : HELP;
  process.stdout.write(`${text}\n`);
}

let connect: string | undefined;
let connectArgs: string[] = [];
let serverArgs: string[];
try {
  const verification = extractVerifyFlows(argv);
  if (verification.value) process.env[VERIFY_FLOWS_ENV] = verification.value;
  const permissions = extractProfilePermissions(verification.rest);
  if (permissions.value) process.env[PROFILE_PERMISSIONS_ENV] = permissions.value;
  serverArgs = permissions.rest;
  if (!help) {
    const flags = extractConnect(serverArgs);
    connect = flags.connect;
    if (connect !== undefined) connectArgs = [...(flags.serverArgs ?? []), ...flags.rest];
    serverArgs = flags.rest;
  }
} catch (err) {
  process.stderr.write(`turno-browser-mcp: ${(err as Error).message}\n`);
  process.exit(2);
}
if (connect !== undefined) {
  try {
    if (process.env.TURNO_BROWSER_BLOCK_PRIVATE === "on")
      throw new Error("set --block-private on the background server before connecting");
    await runConnect(connect, process.env, connectArgs);
  } catch (err) {
    process.stderr.write(`turno-browser-mcp: ${(err as Error).message}\n`);
    process.exit(1);
  }
  process.exit(0);
}

let built: BuiltArgv;
let background: BackgroundFlags;
try {
  background = extractBackground(serverArgs);
  built = buildArgv(background.rest);
  if (background.background && built.identity === undefined)
    throw new Error("--background needs --identity <id>: it serves one identity's browser");
} catch (err) {
  process.stderr.write(`turno-browser-mcp: ${(err as Error).message}\n`);
  process.exit(2);
}
const [builtOptions] = splitArgs(built.args);
const [explicitOptions] = splitArgs(background.rest);
if (built.tuning?.cursor !== undefined) process.stderr.write(`turno-browser-mcp: ${CURSOR_DEPRECATED}\n`);
for (const warning of built.warnings ?? []) process.stderr.write(`turno-browser-mcp: ${warning}\n`);

if (built.identity !== undefined && built.userDataDir) mkdirSync(built.userDataDir, { recursive: true, mode: 0o700 });
if (built.tempDir) {
  const dir = built.tempDir;
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}
if (built.config && !help) {
  mkdirSync(dirname(built.config.path), { recursive: true, mode: 0o700 });
  writeFileSync(built.config.path, `${JSON.stringify(built.config.data, null, 2)}\n`, { mode: 0o600 });
}
if (built.userDataDir && !help) {
  const swept = await sweepOrphan(built.userDataDir);
  if (swept.action === "exited" || swept.action === "killed") {
    process.stderr.write(
      `turno-browser-mcp: closed a Chrome an earlier run left open on this profile (pid ${swept.pid})\n`,
    );
  } else if (swept.action === "survived") {
    process.stderr.write(
      `turno-browser-mcp: a Chrome an earlier run left open on this profile (pid ${swept.pid}) did not stop\n`,
    );
  }
  installShutdownGuard(built.userDataDir, { stdin: !background.background });
}

if (!help && readMode(built)) {
  const jar = built.identity !== undefined ? lightpandaCookieJar(built.identity, process.env) : undefined;
  for (const swept of await sweepOrphanLightpandas(jar)) {
    process.stderr.write(
      swept.action === "survived"
        ? `turno-browser-mcp: a Lightpanda an earlier run left open (pid ${swept.pid}) did not stop\n`
        : `turno-browser-mcp: closed a Lightpanda an earlier run left open (pid ${swept.pid})\n`,
    );
  }
}

/** True when this server runs on Lightpanda (`--engine lightpanda`, or the identity's engine). */
function readMode(argv: BuiltArgv): boolean {
  return engineKind(argv) === "lightpanda";
}

/** The engine this server's launches use, or undefined when identity.json or a flag is bad. */
function engineKind(argv: BuiltArgv): string | undefined {
  try {
    const settings = argv.identity !== undefined ? readIdentitySettings(argv.identity, process.env) : undefined;
    return engineChoice(argv.engineFlags ?? {}, settings).kind;
  } catch {
    return undefined; // the launch reports a bad identity.json or flag
  }
}

// A virtual display of the server's own (`virtual-display.ts`), before anything reads DISPLAY:
// Playwright's default turns headed once DISPLAY is set. Read and attach mode need no display.
const displayMode = virtualDisplayMode(process.env, built.virtualDisplay);
if (!help && displayMode !== "off") {
  const kind = engineKind(built);
  const headless = builtOptions.includes("--headless") || /^(1|true)$/i.test(process.env.PLAYWRIGHT_MCP_HEADLESS ?? "");
  const needed =
    kind !== "lightpanda" &&
    kind !== "attach" &&
    virtualDisplaySkip(process.platform, process.env, headless) === undefined;
  const xvfb = needed ? findXvfb(process.env) : undefined;
  if (needed && !xvfb) {
    if (displayMode === "on") {
      process.stderr.write(
        `turno-browser-mcp: a virtual display was asked for (--virtual-display or TURNO_BROWSER_VIRTUAL_DISPLAY), and there is no Xvfb: ${XVFB_INSTALL_HINT}, or set TURNO_XVFB_PATH\n`,
      );
      process.exit(2);
    }
    process.stderr.write(
      `turno-browser-mcp: no display and no Xvfb, so Chrome runs headless (some sites refuse a headless Chrome); for a headed one, ${XVFB_INSTALL_HINT}\n`,
    );
  }
  if (xvfb) {
    for (const swept of await sweepOrphanXvfbs())
      process.stderr.write(
        swept.action === "survived"
          ? `turno-browser-mcp: an Xvfb an earlier run left open (pid ${swept.pid}) did not stop\n`
          : `turno-browser-mcp: stopped an Xvfb an earlier run left open (pid ${swept.pid})\n`,
      );
    try {
      const vd = await startVirtualDisplay({ xvfb });
      process.on("exit", () => vd.stop());
      process.env.DISPLAY = vd.display;
      process.env.XAUTHORITY = vd.xauthority;
      process.stderr.write(
        `turno-browser-mcp: started a virtual display ${vd.display} (Xvfb pid ${vd.pid}) for a headed Chrome\n`,
      );
    } catch (err) {
      process.stderr.write(`turno-browser-mcp: could not start a virtual display: ${(err as Error).message}\n`);
      if (displayMode === "on") process.exit(2);
      process.stderr.write("turno-browser-mcp: Chrome runs headless (TURNO_BROWSER_VIRTUAL_DISPLAY=off skips Xvfb)\n");
    }
  }
}

const identity = built.identity !== undefined ? { id: built.identity, env: process.env } : undefined;
const captureCover = captureCoverSetting(built.captureCover, identity?.env ?? process.env);
if (!captureCover && !help) process.stderr.write(`${COVER_OFF_LINE}\n`);
// `status` shows when the identity last served a call; the background server counts its own.
if (identity && !background.background && !help) watchStdinCalls(identity.id, identity.env);
await runHost(built.args, {
  browserFlag: explicitOptions.some((arg) => arg === "--browser" || arg.startsWith("--browser=")),
  compact,
  ...(identity ? { identity } : {}),
  ...(built.tuning ? { tuning: built.tuning } : {}),
  ...(built.engineFlags ? { engineFlags: built.engineFlags } : {}),
  ...(built.live ? { live: built.live } : {}),
  ...(built.blockPrivate ? { blockPrivate: built.blockPrivate } : {}),
  nearest: nearestSetting(built.nearest, identity?.env ?? process.env),
  changeWaits: changeWaitsSetting(built.changeWaits, identity?.env ?? process.env),
  strictCaptures: strictCapturesSetting(built.strictCaptures, identity?.env ?? process.env),
  captureCover,
  fastActions: fastActionsSetting(built.fastActions, identity?.env ?? process.env),
  relay: relaySetting(built.relay, identity?.env ?? process.env),
  ...(background.background && identity
    ? {
        serve: async (host) => {
          try {
            await serveBackground(host, {
              identity,
              headless:
                builtOptions.includes("--headless") || /^(1|true)$/i.test(process.env.PLAYWRIGHT_MCP_HEADLESS ?? ""),
              idleMs: backgroundIdleMs(
                readIdentitySettings(identity.id, identity.env),
                built.tuning,
                background.idleSet ? background.idleMs : undefined,
                background.idleMs,
              ),
              sharing: sharingOf(built.tuning?.sharing, () => {
                const s = readIdentitySettings(identity.id, identity.env);
                const attach = built.engineFlags?.attach ?? s?.attach;
                return s?.sharing ?? (attach !== undefined && attach !== "" ? "session" : "tabs");
              }),
            });
          } catch (err) {
            process.stderr.write(`turno-browser-mcp: ${(err as Error).message}\n`);
            process.exit(1);
          }
        },
      }
    : {}),
});
