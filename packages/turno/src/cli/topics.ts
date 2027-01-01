/**
 * `turno help <topic>`: environment, exit-codes and json (like gh's help topics). Static text
 * only, so a topic loads no command module.
 */
import { EXIT_ROWS } from "./exit.js";
import { columns, examplesBlock } from "./io.js";

/** Variables turno reads, by section: name and what it does. */
const ENVIRONMENT: readonly { title: string; rows: readonly (readonly [string, string])[] }[] = [
  {
    title: "Where turno keeps things",
    rows: [
      ["TURNO_CONFIG_DIR", "config.toml and mcp.toml (default: $XDG_CONFIG_HOME/turno, else ~/.config/turno)"],
      [
        "TURNO_STATE_DIR",
        "state, logs, caches and backups (default: $XDG_STATE_HOME/turno, else ~/.local/state/turno)",
      ],
      [
        "TURNO_DATA_DIR",
        "installed servers and browser identities (default: $XDG_DATA_HOME/turno, else ~/.local/share/turno)",
      ],
      ["TURNO_BIN", "where the launchers go (default: ~/.local/bin)"],
      ["TURNO_HUB", "Claude Code's shared folder (default: ~/.claude)"],
      ["TURNO_HUB_CONFIG", "Claude Code's shared .claude.json (default: ~/.claude.json)"],
      ["TURNO_FONT_DIR", "where turno ui installs the status line font"],
      ["TURNO_APPS_DIR", "where turno looks for terminal apps on macOS (default: /Applications)"],
      ["TURNO_CHROME_APP", "Google Chrome on macOS, for turno open (default: /Applications/Google Chrome.app)"],
      [
        "TURNO_CHROME_BIN",
        "the Chrome program on Linux, for turno open (default: google-chrome, google-chrome-stable, chromium or chromium-browser on PATH)",
      ],
      [
        "TURNO_ORCA",
        "the Orca program turno rotate types into sessions with (default: ORCA_CLI_COMMAND, else orca-ide on Linux and orca elsewhere)",
      ],
      ["TURNO_TMUX", "the tmux program turno rotate types into sessions with (default: tmux)"],
      [
        "TURNO_OPENING",
        "set by turno open for the xdg-open or open it starts; a turno open that finds it refuses, so a link cannot loop (launchers clear it)",
      ],
    ],
  },
  {
    title: "How turno behaves",
    rows: [
      [
        "TURNO_NO_INPUT",
        "1: never ask, exit 2 and name the flag instead (same as --no-input); 0: ask even inside an agent session",
      ],
      ["TURNO_COLOR", "always, never or auto (same as --color); see the order below"],
      ["TURNO_ALLOW_PLAIN", "1: turno auto runs the plain agent when config.toml does not parse"],
      [
        "TURNO_SAFE",
        "1: turno run, turno <profile> and turno auto open the agent in safe mode, without the gateway and the status line (same as --no-gateway)",
      ],
      ["TURNO_NO_UPDATE_CHECK", "1: no daily update check and no notice"],
      ["TURNO_NO_UPDATE_NOTIFIER", "1: same as TURNO_NO_UPDATE_CHECK (the name gh uses)"],
      ["TURNO_REGISTRY", "npm registry for update checks (default: npm_config_registry, else registry.npmjs.org)"],
      [
        "TURNO_SECRET_STORE",
        "system (default): the Keychain, the Secret Service or DPAPI; command:<absolute path>: a secret helper of yours keeps the keychain: items and the browser vault instead (servers and containers); turno mcp daemon start writes it into the gateway's service, so run it again after a change",
      ],
      ["TURNO_BROWSER_IDLE", "turno-browser closes Chrome after this long without a tool call (default: 15m)"],
      ["TURNO_BROWSER_ONLY_CHANGED", "on: run flows with changed replay inputs in a flow suite (default: off)"],
      ["TURNO_BROWSER_DETECT_FLAKY", "on: retry a failing flow once in a flow suite (default: off)"],
      ["TURNO_BROWSER_ALLOW_FLAKY", "on: allow a flaky flow result in a flow suite (default: off)"],
      ["TURNO_BROWSER_VERIFY_FLOWS", "on: verify read steps after saving a named flow (default: off)"],
      [
        "TURNO_BROWSER_ORPHAN_GUARD",
        "on: clean up the managed Chrome process group when its owner exits (default: off)",
      ],
      [
        "TURNO_BROWSER_MCP_INPUT",
        "on: mcpd relays form confirmations and sampling during tool calls from stateless clients (default: off; turno mcp daemon run --mcp-input wins)",
      ],
      [
        "TURNO_BROWSER_COMPACT",
        "on: use short plain text for browser commands; auto: use it in agent sessions outside a terminal (default: off; --compact-output wins)",
      ],
      [
        "TURNO_BROWSER_PROFILE_PERMISSIONS",
        "on: report identity path permissions in doctor and at launch (default: off)",
      ],
      ["TURNO_BROWSER_BLOCK_PRIVATE", "on: refuse browser proxy connections to restricted addresses (default: off)"],
      ["TURNO_BROWSER_FAST_ACTIONS", "on: use one target inspection for action cover checks (default: off)"],
      [
        "TURNO_BROWSER_RELAY",
        "on: send person-step notices through the configured ntfy relay (default: off; turno-browser-mcp --relay wins)",
      ],
      ["TURNO_BROWSER_EXPERIMENTAL_CDP", "1: enable local CDP endpoints for identities with consent (default: off)"],
      ["TURNO_CDP_HTTP", "the local CDP HTTP address passed to the program launched for an identity"],
      ["TURNO_CDP_URL", "the local CDP WebSocket address passed to the program launched for an identity"],
      ["TURNO_BROWSER_WEBKIT", "on: select the ephemeral WebKit engine when no engine is specified (default: off)"],
      [
        "TURNO_BROWSER_MAX_BROWSERS",
        "most browsers turno-browser runs at once; more wait in turn (default: `turno browser host set`, or no limit)",
      ],
      [
        "TURNO_BROWSER_CALL_TIMEOUT",
        "turno-browser answers a tool call still running after this long with what is pending, and keeps serving (default: 90s; 0: no limit; tools that wait for a person or a model are not limited)",
      ],
      [
        "TURNO_BROWSER_SCRIPT_TIMEOUT",
        "the same limit for browser_evaluate, browser_evaluate_page and browser_run_code_unsafe, whose scripts may take long on purpose; the checks before and after the script have the call limit (default: 10m; 0: no limit)",
      ],
      [
        "TURNO_BROWSER_SNAPSHOT",
        "full: turno-browser returns page snapshots as Playwright writes them; compact: no changes on an action's result (default: compact, a table of contents for a long page, and an action that stays on the page answers with what changed)",
      ],
      [
        "TURNO_BROWSER_NEAREST",
        "on: an error for a target that is not on the page also lists up to 3 elements of the page now with a similar role and name, each with its ref, from one page snapshot of at most 500 ms; never a field's value (default: off; turno-browser-mcp --nearest wins)",
      ],
      [
        "TURNO_BROWSER_ROLE_PREFILTER",
        "on: role queries with a name skip the elements whose names cannot match before computing those names; content a browser extension adds before or after an element with a style sheet of its own is not seen (default: off; turno-browser-mcp --role-prefilter wins)",
      ],
      [
        "TURNO_BROWSER_FLOW_EXPORT",
        "on: turno-browser flows <id> <flow> --playwright <file> writes the flow as a Playwright test with vault references (default: off; --flow-export wins)",
      ],
      [
        "TURNO_BROWSER_FLOW_PARAMS",
        'a JSON object of parameters for a flow exported as a Playwright test, read when the test runs; a sensitive one takes a store reference such as {"pin":"keychain:work-pin"}',
      ],
      [
        "TURNO_BROWSER_FLOW_REPORT",
        "on: a bare --report on turno-browser flows selects JSON; --report json and --report junit select a format explicitly",
      ],
      [
        "TURNO_BROWSER_REDACT_ONE_PASS",
        "on: turno-browser finds the masked cookie, storage and URL values in a result in one pass of its text instead of one per value; the text it writes is the same (default: off)",
      ],
      [
        "TURNO_BROWSER_NATIVE",
        "off: the captcha solvers draw their pointer plans in TypeScript instead of the native addon, which draws the same plans with the same seed (default: the addon where it is built for this platform); turno browser doctor says which one is in use, and a failure of the addon falls back to TypeScript for the session",
      ],
      [
        "TURNO_BROWSER_CHANGE_WAITS",
        "on: a person step (browser_request_human, a passkey prompt) waits for a change the page reports instead of reading the page every 150 ms, and still reads it once a second, and for a step with until.selector every 150 ms on a page with open shadow roots (default: off; turno-browser-mcp --change-waits wins)",
      ],
      [
        "TURNO_BROWSER_STRICT_CAPTURES",
        "on: turno-browser takes no screenshot or PDF of a tab a vault value or a typed secret went into while it shows that origin; another origin releases it. Screenshots cover password, one-time code, card, secret and vault fields either way (default: off; turno-browser-mcp --strict-captures wins)",
      ],
      [
        "TURNO_BROWSER_CAPTURE_COVER",
        "off: turno-browser's screenshots show password, one-time code, card, secret and vault fields as the page shows them, instead of covering them; TURNO_BROWSER_STRICT_CAPTURES still applies (default: on; turno-browser-mcp --capture-cover wins)",
      ],
      [
        "TURNO_BROWSER_CBOR_PIPE",
        "on: turno-browser speaks to Chrome over its launch pipe in Chrome's own CBOR form instead of JSON; Google Chrome, Chrome for Testing and Chromium only, from the first major it was checked with (default: off; turno-browser-mcp --cbor-pipe wins)",
      ],
      [
        "TURNO_BROWSER_PAGE_SCRIPTS",
        "on: turno-browser also lists browser_evaluate_page, which runs a function in the page's own context, where its globals and functions are (default: off; an identity with consent lists it too)",
      ],
      [
        "TURNO_BROWSER_BACKGROUND_IDLE",
        "the background server of a browser identity exits after this long without a request (default: 15m; 0: never)",
      ],
      [
        "TURNO_BROWSER_EXIT_CHECK",
        "0: turno-browser does not look up where a proxy exits (one HTTPS request to get.geojs.io through the proxy, once a day)",
      ],
      ["TURNO_LIGHTPANDA_PATH", "the Lightpanda binary turno-browser's read mode runs (default: lightpanda on PATH)"],
      [
        "TURNO_BROWSER_NAMES",
        "turno: turno-browser-mcp names commands the way turno types them (turno sets it on the servers it starts)",
      ],
      [
        "TURNO_BROWSER_SESSION",
        "the session name of turno browser do (same as --session; default: default), to keep several apart",
      ],
      [
        "TURNO_CAMOUFOX_PATH",
        "the Camoufox executable turno-browser's camoufox engine runs (default: the newest in Camoufox's cache)",
      ],
      [
        "TURNO_PLAYWRIGHT_CORE",
        "the playwright-core folder the camoufox engine runs on (default: the one next to turno-browser)",
      ],
      [
        "TURNO_BROWSER_ACT_CLI",
        "off: natural language actions never run the Claude Code CLI or Codex (MCP sampling and API keys still count)",
      ],
      [
        "TURNO_BROWSER_CAPTCHA_ENDPOINT",
        "a task-api captcha solver's URL, for identities without a captcha group (with TURNO_BROWSER_CAPTCHA_KEY)",
      ],
      ["TURNO_BROWSER_CAPTCHA_KEY", "that solver's account key, hidden from every result"],
      ["TURNO_BROWSER_NOTIFY", "off: turno-browser shows no notification of the system, for any identity"],
      [
        "TURNO_BROWSER_VIRTUAL_DISPLAY",
        "auto (default): on Linux without a display, each turno-browser server that is not headless starts an Xvfb of its own where Xvfb is installed; on: Xvfb or no server (same as --virtual-display); off: never",
      ],
      ["TURNO_XVFB_PATH", "the Xvfb that virtual display runs (default: Xvfb on PATH)"],
      [
        "TURNO_BROWSER_CODE_HELPER",
        "command:<absolute path>: the program browser_login asks for a one-time code a site sends by email or SMS, when the vault holds no TOTP secret for it",
      ],
      [
        "TURNO_TEST_UNTOLD",
        "for turno-browser's own tests only: the browser is taken not to tell a page's Chrome target or opener when its URL holds this text (*: every page), and has 10 s to tell every other page's",
      ],
      [
        "TURNO_TEST_UNWATCHED",
        "for turno-browser's own tests only: the browser is taken not to answer the watch of a page's web storage writes when its URL holds this text",
      ],
      [
        "TURNO_TEST_SLOW_WATCH",
        "for turno-browser's own tests only (<ms>:<text>): the browser answers the watch of a page's web storage writes that many ms later when its URL holds the text",
      ],
    ],
  },
  {
    title: "Set by turno for the agents it starts (read them, do not set them)",
    rows: [
      ["TURNO_PROFILE", "the profile a launcher opened"],
      ["TURNO_AGENT", "that profile's agent (codex, copilot, cursor)"],
      ["TURNO_SESSION_PID", "the agent's process id, sent to the gateway"],
      ["TURNO_SESSION_CWD_B64", "the agent's folder (base64url), sent to the gateway"],
      ["TURNO_MCPD_TOKEN", "the profile's gateway token, for agents that read headers from the environment"],
      ["TURNO_MCPD_SERVICE", "set by the mcpd service file (LaunchAgent or systemd unit)"],
      [
        "TURNO_ROTATE_SERVICE",
        "set by the rotate service file (LaunchAgent or systemd unit): turno rotate watch keeps waiting while rotate is off",
      ],
      [
        "TURNO_BROWSER_PROMPTED_PARAMS",
        "set by turno browser replay for the server it starts: the parameters typed at its hidden prompt",
      ],
      [
        "TURNO_BROWSER_ACT_CHILD",
        "set by turno-browser for the Claude Code CLI or Codex it runs: a turno-browser under it never runs one again",
      ],
      ["TURNO_BROWSER_IDENTITY", "set by turno-browser for the one-time code helper it runs: the identity that asks"],
      ["TURNO_BROWSER_SITE", "for the one-time code helper: the vault site the code is for"],
      ["TURNO_BROWSER_ORIGIN", "for the one-time code helper: the origin of the page that asks for the code"],
      ["TURNO_BROWSER_SINCE", "for the one-time code helper: an ISO time; a code sent before it is an old one"],
    ],
  },
  {
    title: "Standard variables turno honors",
    rows: [
      ["NO_COLOR", "set and not empty: no colors (no-color.org)"],
      ["FORCE_COLOR", "0 or false: no colors; anything else: colors, also in a pipe"],
      ["CLICOLOR_FORCE", "set and not 0: colors, also in a pipe"],
      ["CLICOLOR", "0: no colors"],
      ["TERM", "dumb: no colors"],
      ["COLUMNS", "the width to lay out for (default: the terminal's, else 80)"],
      ["DO_NOT_TRACK", "1: no update check (turno sends nothing else anywhere)"],
      ["CI", "set: no update check"],
      ["NO_UPDATE_NOTIFIER", "1: no update check"],
      [
        "XDG_CONFIG_HOME, XDG_STATE_HOME, XDG_DATA_HOME, XDG_CACHE_HOME",
        "base folders, when the TURNO_* ones are not set",
      ],
      ["VISUAL, EDITOR", "the editor of turno config edit"],
      [
        "NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE",
        "Node's compile cache (turno and turno-browser keep it in $XDG_CACHE_HOME/turno)",
      ],
    ],
  },
];

function environment(): string[] {
  const out = ["Environment variables turno reads.", ""];
  for (const s of ENVIRONMENT) out.push(`${s.title}:`, columns(s.rows, 2, 26), "");
  out.push(
    "Colors: the first that applies wins: --color, TURNO_COLOR, NO_COLOR, FORCE_COLOR,",
    "CLICOLOR_FORCE, then CLICOLOR=0 or TERM=dumb, then whether output is a terminal.",
    "--json output is colored only on a terminal.",
    "",
    examplesBlock([
      "NO_COLOR=1 turno status",
      "TURNO_NO_INPUT=1 turno profile remove work  # fails fast instead of asking",
      "TURNO_CONFIG_DIR=/tmp/t turno doctor",
      "TURNO_SAFE=1 turno work  # without the gateway, to tell whether a problem is turno's",
    ]),
  );
  return out;
}

function exitCodes(): string[] {
  return [
    "Exit codes. Scripts, hooks and status lines can rely on these.",
    "",
    columns(
      EXIT_ROWS.map(([code, name, what]) => [`${code}  ${name}`, what] as const),
      2,
      20,
    ),
    "",
    "With --json, an error is one JSON line on stderr with the same code:",
    '  {"schemaVersion":1,"error":{"code":"no_profile","exitCode":3,"message":"..."}}',
    "",
    examplesBlock([
      "turno profile which --check || turno profile assign . work",
      "turno mcp daemon status >/dev/null; [ $? -eq 5 ] && turno mcp daemon start",
    ]),
  ];
}

function json(): string[] {
  return [
    "JSON output. Read commands take --json:",
    "",
    columns(
      [
        ["--json", "every field, as one indented document"],
        ["--json=fields", "the field names, one per line, and nothing else"],
        ["--json=a,b", "only those fields; an unknown one is a usage error (exit 2) that lists the known ones"],
        [
          "--watch --json",
          "one compact JSON record per line (NDJSON) until Ctrl-C (turno limit show, turno mcp top); turno mcp log --follow --json too",
        ],
      ],
      2,
      16,
    ),
    "",
    "Every object carries schemaVersion, and so does each element of a list. A version",
    "goes up only when a field is removed or renamed or changes meaning (the changelog",
    "says so); new fields keep it. Errors under --json are JSON on stderr (turno help",
    "exit-codes). turno config get prints a config value as it is in config.toml.",
    "",
    examplesBlock([
      "turno status --json=fields",
      "turno profile list --json=name,email",
      "turno limit show --watch --json | jq -c '.fiveHour'",
    ]),
  ];
}

export const TOPICS: Readonly<Record<string, { summary: string; text: () => string[] }>> = {
  environment: { summary: "every environment variable turno reads", text: environment },
  "exit-codes": { summary: "what each exit code means", text: exitCodes },
  json: { summary: "the --json contract: fields, schemaVersion, NDJSON, errors", text: json },
};
