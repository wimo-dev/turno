import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CliError,
  Exit,
  type FlagSpec,
  type Io,
  JSON_FLAG,
  type Parsed,
  bool,
  callArguments,
  columns,
  emit,
  examplesBlock,
  fail,
  jsonArg,
  jsonOutput,
  parseFlags,
  str,
  type Sub,
} from "turno-core/cli";
import { HUMANIZE_LEVELS } from "../humanize.js";
import { identityExists } from "../ids.js";
import { NOTE_HEADINGS } from "../notes.js";
import { type ActionTiming, describeTiming } from "../timing.js";
import { parseDuration } from "../units.js";
import type { Ctx } from "./context.js";

/**
 * `<browser> do <id> <action>`: one browser action on an identity's browser from the shell, for
 * coding agents that prefer commands over MCP tools. Each action is one stock (or turno) tool call
 * to the identity's turno-browser-mcp, the server agents use, so every rule of the identity
 * applies as it does to an agent: the tab locks or the one-session lease, attach mode, read mode's
 * refusals, humanize, recordings, the vault. How the call reaches the server, and what makes
 * several commands one session, is the host's transport (`DoTransport`): inside turno, mcpd.
 *
 * The output is short and stable: `url:` and `title:` lines, then what the action returned. The
 * code upstream ran and the snapshot file an action saves on the server are left out; a snapshot
 * comes from `snapshot` (or `--snapshot` after an action).
 */

/** `do --json`: one object per command. */
const DO_JSON = jsonOutput([
  "identity",
  "server",
  "profile",
  "session",
  "action",
  "tool",
  "ok",
  "page",
  "result",
  "snapshot",
  "file",
  "notes",
  "error",
  "cpu",
  "timing",
]);

/** `do <id> tools --json`. */
const DO_TOOLS_JSON = jsonOutput(["identity", "tools", "refused"]);

/** A tool call's result as an MCP client returns it. */
export interface ToolResult {
  content?: unknown;
  isError?: boolean | undefined;
  _meta?: Record<string, unknown> | undefined;
}

/** One item of a tool result's content. */
interface ContentItem {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
  /** `turno/note` marks a server note in an item of its own (`MARKED_NOTE_HEADINGS`). */
  _meta?: Record<string, unknown>;
}

/** A text item the server marked as its note, not part of what the tool returned. */
function markedNote(c: ContentItem): boolean {
  return c.type === "text" && typeof c._meta === "object" && c._meta !== null && "turno/note" in c._meta;
}

/** The `session` field of `do --json`. */
export interface DoSessionInfo {
  name: string;
  ownerPid: number;
  owner: string;
  /** True when the command continued a saved session, false when it opened one, null for `end`. */
  resumed: boolean | null;
}

/** One session of `do`, open for one command. */
export interface DoSession {
  /** True when this continues a session an earlier command opened. */
  readonly resumed: boolean;
  /**
   * Call one tool in the session, within `timeoutMs`. A call the server refuses or cannot take
   * throws a CliError that names the tool; the session is kept for the next command.
   */
  call(tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<ToolResult>;
  /** End the session now (after `close`): the next command opens a new one. */
  end(): Promise<void>;
  /** The media features `emulate` set in this session, when the transport keeps them. */
  readonly emulation?: Emulation;
  /** Keep what `emulate` set, with the session, for `session` and the session's next tabs. */
  setEmulation?(e: Emulation): void;
}

/** The server of one identity and the session the commands of this shell or agent belong to. */
export interface DoTarget {
  /** What every `--json` object starts with: the identity, and the server and profile when there are. */
  head: { identity: string; server: string | null; profile: string | null };
  /** The `session` field of `--json`. */
  info(resumed: boolean | null): DoSessionInfo;
  /** `do <id> session`: whether a session is saved, and the lines that describe it. */
  describe(io: Io): { open: boolean; lines: string[] };
  /** What `emulate` set in the saved session, when the transport keeps it. */
  emulation?(): Emulation | undefined;
  /** `do <id> end`: end the saved session at once; false when there was none. */
  end(): Promise<boolean>;
  /** After `end`: what still runs (the server and its Chrome) and how to close it now, when anything does. */
  afterEnd?(): string | undefined;
  /** Open a session, or continue the saved one, run `fn` in it, and keep it for the next command. */
  session<T>(fn: (s: DoSession) => Promise<T>): Promise<T>;
}

/**
 * How `do` reaches an identity's server: inside turno, mcpd (each command one gateway session of
 * the profile); on its own, a background server per identity.
 */
export interface DoTransport {
  /** Help paragraphs: how an action reaches the server, how a session lives, the output and flags. */
  help: { intro: string; session: string; output: string };
  /** Flags of its own (turno's `--profile`), parsed with the action's. */
  flags: FlagSpec;
  /** The server that serves identity `id`, and this caller's session; throws when there is none. */
  target(id: string, p: Parsed, io: Io, action?: string): Promise<DoTarget>;
}

/** The generic paragraph about output and flags, for a transport without flags of its own. */
const DO_OUTPUT = `Output: url: and title: lines, then what the action returned; errors go to stderr with exit 1.
--snapshot after an action prints the snapshot too; --json prints one object.
--timeout <seconds> (default 120) bounds one action; attach mode can wait for Chrome's consent
dialog.`;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** How an action's result is printed. */
type Shape = "page" | "snapshot" | "read" | "screenshot" | "pdf" | "result" | "raw";

interface Call {
  tool: string;
  args: Record<string, unknown>;
}

interface Action {
  synopsis: string;
  summary: string;
  flags?: FlagSpec;
  /** Fewest and most positionals after the action name. */
  min: number;
  max: number;
  shape: Shape;
  build(pos: string[], p: Parsed, stdin: () => Promise<string>): Call | Promise<Call>;
}

const DEFAULT_MAX_CHARS = 20_000;

/** `do emulate`'s flags: the media feature, browser_emulate_media's argument and the values. */
const MEDIA: Record<string, { arg: string; values: string[] }> = {
  "color-scheme": { arg: "colorScheme", values: ["light", "dark"] },
  "reduced-motion": { arg: "reducedMotion", values: ["reduce", "no-preference"] },
  "forced-colors": { arg: "forcedColors", values: ["active", "none"] },
  contrast: { arg: "contrast", values: ["more", "no-preference"] },
};

/** What a session emulates, by flag (`color-scheme: dark`, `cpu: 4`). */
export type Emulation = Record<string, string>;

/**
 * browser_emulate_media's arguments for `e`; a feature set to `default` clears its override. The
 * CPU rate goes in `_meta.cpuRate`, which the server applies with `Emulation.setCPUThrottlingRate`.
 */
function mediaArgs(e: Emulation): Record<string, unknown> {
  const { cpu, ...media } = e;
  const args = Object.fromEntries(Object.entries(media).map(([f, v]) => [MEDIA[f]!.arg, v === "default" ? null : v]));
  return cpu === undefined ? args : { ...args, _meta: { cpuRate: cpu === "default" ? 1 : Number(cpu) } };
}

/** browser_emulate_media's arguments that clear what `e` set. */
export function clearMedia(e: Emulation): Record<string, unknown> {
  return mediaArgs(Object.fromEntries(Object.keys(e).map((f) => [f, "default"])));
}

/**
 * Under humanize `full`, a site may compare what the page reports with the platform: forced colors
 * (Windows' contrast mode) on another platform is refused, since a real Chrome there never reports
 * it, and the other features get a warning that they are an override of the page.
 */
function emulateUnderFull(c: Ctx, id: string, p: Parsed, flag: string | undefined, io: Io): void {
  const level = flag ?? c.api.checkIdentitySettings(id, io.env).settings?.humanize?.level;
  if (level !== "full") return;
  const platform = c.deps.platform ?? process.platform;
  if (str(p, "forced-colors") === "active" && platform !== "win32")
    fail(
      `--forced-colors active is Windows' contrast mode, and a real Chrome on ${platform} never reports it: ${id} runs at humanize full, so emulate refuses it`,
    );
  if (Object.keys(MEDIA).some((f) => str(p, f) !== undefined && str(p, f) !== "default"))
    io.err(
      "warning: humanize is full: emulated media features are an override of the page, not the system's; meant for testing your own site",
    );
}

function emulationText(e: Emulation | undefined): string {
  const set = Object.entries(e ?? {});
  return set.length
    ? set.map(([f, v]) => (f === "cpu" ? `cpu ${v}x slower` : `${f} ${v}`)).join(", ")
    : "nothing (the browser's own media features)";
}

function int(p: Parsed, name: string): number | undefined {
  const v = str(p, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) fail(`--${name} must be a whole number, not "${v}"`);
  return n;
}

function num(p: Parsed, name: string): number | undefined {
  const v = str(p, name);
  if (v !== undefined && !Number.isFinite(Number(v))) fail(`--${name} must be a number, not "${v}"`);
  return v === undefined ? undefined : Number(v);
}

/** `o` without its undefined values. */
const defined = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const ACTIONS: Record<string, Action> = {
  open: {
    synopsis: "<url> [--wait-server <duration>]",
    summary: "go to a URL in the session's tab; --wait-server 30s tries again while the server refuses connections",
    flags: { "wait-server": { type: "string" } },
    min: 1,
    max: 1,
    shape: "page",
    build: ([url]) => ({ tool: "browser_navigate", args: { url } }),
  },
  back: {
    synopsis: "",
    summary: "go back in the tab's history",
    min: 0,
    max: 0,
    shape: "page",
    build: () => ({ tool: "browser_navigate_back", args: {} }),
  },
  snapshot: {
    synopsis: "[<ref>] [--depth <n>]",
    summary: "the page's accessibility tree with refs (e12) to act on; <ref> limits it to one element",
    flags: { depth: { type: "string" } },
    min: 0,
    max: 1,
    shape: "snapshot",
    build: ([ref], p) => {
      const depth = int(p, "depth");
      return {
        tool: "browser_snapshot",
        args: { ...(ref ? { target: ref } : {}), ...(depth !== undefined ? { depth } : {}) },
      };
    },
  },
  read: {
    synopsis: "[<ref>] [--max-chars <n>]",
    summary: `the visible text of the page or one element (first ${DEFAULT_MAX_CHARS} characters; --max-chars 0 for all)`,
    flags: { "max-chars": { type: "string" } },
    min: 0,
    max: 1,
    shape: "read",
    // turno reads the text itself (browser_read's text): no script of the agent runs in the page.
    build: ([ref]) => ({ tool: "browser_read", args: { text: true, ...(ref ? { target: ref } : {}) } }),
  },
  find: {
    synopsis: "<text>",
    summary: "elements whose text matches, with their refs",
    min: 1,
    max: 1,
    shape: "result",
    build: ([text]) => ({ tool: "browser_find", args: { text } }),
  },
  click: {
    synopsis: "<ref> [--double] [--right] [--follow [--close-previous]]",
    summary: "click an element; --follow moves to the tab it opens, --close-previous closes the one it left",
    flags: {
      double: { type: "boolean" },
      right: { type: "boolean" },
      follow: { type: "boolean" },
      "close-previous": { type: "boolean" },
    },
    min: 1,
    max: 1,
    shape: "page",
    build: ([target], p) => ({
      tool: "browser_click",
      args: {
        target,
        ...(bool(p, "double") ? { doubleClick: true } : {}),
        ...(bool(p, "right") ? { button: "right" } : {}),
        ...(bool(p, "follow") ? { follow: true } : {}),
        ...(bool(p, "close-previous") ? { closePrevious: true } : {}),
      },
    }),
  },
  type: {
    synopsis: "<ref> <text|-> [--submit] [--slowly [--clear]]",
    summary: "fill a field (- reads the text from stdin); --submit presses Enter after",
    flags: { submit: { type: "boolean" }, slowly: { type: "boolean" }, clear: { type: "boolean" } },
    min: 2,
    max: 2,
    shape: "page",
    build: async ([target, text], p, stdin) => {
      const args = {
        target,
        text: text === "-" ? (await stdin()).replace(/\r?\n$/, "") : text,
        ...(bool(p, "submit") ? { submit: true } : {}),
        ...(bool(p, "slowly") ? { slowly: true } : {}),
      };
      if (!bool(p, "clear")) return { tool: "browser_type", args };
      // Without --slowly, type fills the field, which replaces its text already.
      if (!args.slowly) fail("--clear goes with --slowly: without it, type already replaces the field's text");
      // --slowly types key by key after the text the field holds: empty it first, in the same call.
      const actions = [
        { tool: "browser_type", arguments: { target, text: "" } },
        { tool: "browser_type", arguments: args },
      ];
      return { tool: "browser_batch", args: { actions } };
    },
  },
  press: {
    synopsis: "<key>",
    summary: "press a key (Enter, Escape, ArrowDown, Control+a); a character with no key (é) is typed",
    min: 1,
    max: 1,
    shape: "page",
    build: ([key]) => ({ tool: "browser_press_key", args: { key } }),
  },
  select: {
    synopsis: "<ref> <value>...",
    summary: "choose options of a select element",
    min: 2,
    max: 50,
    shape: "page",
    build: ([target, ...values]) => ({ tool: "browser_select_option", args: { target, values } }),
  },
  hover: {
    synopsis: "<ref>",
    summary: "move the pointer over an element",
    min: 1,
    max: 1,
    shape: "page",
    build: ([target]) => ({ tool: "browser_hover", args: { target } }),
  },
  wait: {
    synopsis: "[--text <t>] [--gone <t>] [--seconds <n>]",
    summary: "wait for text to appear or go, or for some seconds",
    flags: { text: { type: "string" }, gone: { type: "string" }, seconds: { type: "string" } },
    min: 0,
    max: 0,
    shape: "page",
    build: (_pos, p) => {
      const text = str(p, "text");
      const gone = str(p, "gone");
      const seconds = str(p, "seconds");
      if (text === undefined && gone === undefined && seconds === undefined)
        fail("wait needs --text, --gone or --seconds");
      const time = seconds === undefined ? undefined : Number(seconds);
      if (time !== undefined && !(time >= 0)) fail(`--seconds must be a number, not "${seconds}"`);
      return {
        tool: "browser_wait_for",
        args: {
          ...(text !== undefined ? { text } : {}),
          ...(gone !== undefined ? { textGone: gone } : {}),
          ...(time !== undefined ? { time } : {}),
        },
      };
    },
  },
  resize: {
    synopsis: "<width>x<height>",
    summary: "set the tab's viewport to a size in CSS pixels, like 1280x800",
    min: 1,
    max: 1,
    shape: "page",
    build: ([size]) => {
      const [, w, h] = /^(\d+)x(\d+)$/.exec(size ?? "") ?? [];
      if (!(Number(w) >= 1 && Number(h) >= 1))
        fail(`resize takes <width>x<height> in pixels, 1 or more each, like 1280x800, not "${size}"`);
      return { tool: "browser_resize", args: { width: Number(w), height: Number(h) } };
    },
  },
  screenshot: {
    synopsis: "[--out <file.png>] [--full]",
    summary: "save a PNG of the tab (default: a file in the temporary folder) and print its path",
    flags: { out: { type: "string" }, full: { type: "boolean" } },
    min: 0,
    max: 0,
    shape: "screenshot",
    build: (_pos, p) => ({
      tool: "browser_take_screenshot",
      args: { type: "png", scale: "css", ...(bool(p, "full") ? { fullPage: true } : {}) },
    }),
  },
  pdf: {
    synopsis:
      "[--out <file.pdf>] [--format <A4|Letter|...>] [--landscape] [--margin <len>[,<right>,<bottom>,<left>]] [--scale <n>] [--page-ranges <1-3,5>] [--media print|screen] [--background] [--css-page-size]",
    summary: "save the tab as a PDF (Chromium only) and print its path (default: a file in the temporary folder)",
    flags: Object.fromEntries([
      ...["out", "format", "margin", "scale", "page-ranges", "media"].map((f) => [f, { type: "string" }]),
      ...["landscape", "background", "css-page-size"].map((f) => [f, { type: "boolean" }]),
    ]) as FlagSpec,
    min: 0,
    max: 0,
    shape: "pdf",
    build: async (_pos, p) => {
      const margin = str(p, "margin")?.split(",");
      if (margin && margin.length !== 1 && margin.length !== 4)
        fail(`--margin takes one length or four (top,right,bottom,left), not "${str(p, "margin")}"`);
      const [top, right = top, bottom = top, left = right] = margin ?? [];
      const given = {
        format: str(p, "format"),
        landscape: bool(p, "landscape") || undefined,
        printBackground: bool(p, "background") || undefined,
        preferCSSPageSize: bool(p, "css-page-size") || undefined,
        margin: margin && { top, right, bottom, left },
        scale: num(p, "scale"),
        pageRanges: str(p, "page-ranges"),
        media: str(p, "media"),
      };
      // The tool's own schema, so a bad value opens no session.
      const problem = (await import("../pdf-tool.js")).pdfOptionsProblem(defined(given));
      if (problem) fail(problem);
      return { tool: "browser_pdf_save", args: defined(given) };
    },
  },
  save: {
    synopsis: "[--label <word>] [--full]",
    summary:
      "save the tab's screenshot, HTML (masked as a result is) and PDF (Chromium only) into a new folder of the server's output folder, and print the paths",
    flags: { label: { type: "string" }, full: { type: "boolean" } },
    min: 0,
    max: 0,
    shape: "result",
    build: async (_pos, p) => {
      const args = defined({ label: str(p, "label"), fullPage: bool(p, "full") || undefined });
      // The tool's own schema, so a bad label opens no session.
      const problem = (await import("../save-page.js")).saveOptionsProblem(args);
      if (problem) fail(problem);
      return { tool: "browser_save_page", args };
    },
  },
  tabs: {
    synopsis: "[new [<url>] | select <n> | close <n>]",
    summary: "the browser's tabs (others' marked in use), or open, pick or close one",
    min: 0,
    max: 2,
    shape: "result",
    build: ([what, value]) => {
      if (what === undefined || what === "list") return { tool: "browser_tabs", args: { action: "list" } };
      if (what === "new") return { tool: "browser_tabs", args: { action: "new", ...(value ? { url: value } : {}) } };
      if (what === "select" || what === "close") {
        const index = Number(value);
        if (value === undefined || !Number.isInteger(index) || index < 0)
          fail(`tabs ${what} needs a tab number from 'tabs', for example: tabs ${what} 1`);
        return { tool: "browser_tabs", args: { action: what, index } };
      }
      return fail(`tabs takes new, select <n> or close <n>, not "${what}"`);
    },
  },
  emulate: {
    synopsis: `${Object.entries(MEDIA)
      .map(([f, { values }]) => `[--${f} ${values.join("|")}]`)
      .join(" ")} [--cpu <rate>]`,
    summary: "emulate CSS media features or a slower CPU for the rest of the session (default drops one)",
    flags: Object.fromEntries([...Object.keys(MEDIA), "cpu"].map((f) => [f, { type: "string" as const }])),
    min: 0,
    max: 0,
    shape: "page",
    build: (_, p) => {
      const set: Emulation = {};
      for (const [f, { values }] of Object.entries(MEDIA)) {
        const v = str(p, f);
        if (v !== undefined && v !== "default" && !values.includes(v))
          fail(`--${f} takes ${[...values, "default"].join(", ")}, not "${v}"`);
        if (v !== undefined) set[f] = v;
      }
      const cpu = str(p, "cpu");
      if (cpu !== undefined && cpu !== "default" && !(Number(cpu) >= 1))
        fail(`--cpu takes how many times slower the CPU runs, 1 or more (like 4), or default, not "${cpu}"`);
      if (cpu !== undefined) set.cpu = cpu;
      if (!Object.keys(set).length)
        fail(`emulate needs at least one of --${[...Object.keys(MEDIA), "cpu"].join(", --")}`);
      return { tool: "browser_emulate_media", args: mediaArgs(set) };
    },
  },
  login: {
    synopsis: "<site>",
    summary: "sign in with a vault credential (<browser> vault); the value never reaches the shell",
    min: 1,
    max: 1,
    shape: "result",
    build: ([site]) => ({ tool: "browser_login", args: { site } }),
  },
  call: {
    synopsis: "<tool> [--args <json>] [--arg key=value]... [--result-only [--out <file>]]",
    summary:
      "any tool of the identity's server, in this session (browser_batch, browser_fill_form...); --result-only prints only what it returned, and --out <file> saves its image, or its text in UTF-8 (how to save what browser_network_requests and browser_network_request return); call <tool> --help prints the tool's parameters",
    flags: {
      args: { type: "string" },
      arg: { type: "string", multiple: true },
      "result-only": { type: "boolean" },
      out: { type: "string" },
    },
    min: 1,
    max: 1,
    shape: "raw",
    build: ([tool], p) => ({
      tool: tool!,
      args: callArguments(str(p, "args"), (p.values.arg as string[] | undefined) ?? []),
    }),
  },
  close: {
    synopsis: "",
    summary: "close the session's tabs (the whole browser when it serves one session) and end the session",
    min: 0,
    max: 0,
    shape: "result",
    build: () => ({ tool: "browser_close", args: {} }),
  },
};

/** A navigation's error when nothing listens at the address (Chrome's, then Firefox's). */
const REFUSED = /net::ERR_CONNECTION_REFUSED|NS_ERROR_CONNECTION_REFUSED/;

/**
 * A navigation that ran into another one to the same address: after a refusal, Chrome reloads its
 * own connection-error page by itself (about 1 s later, then after longer waits), and a try that
 * starts as that reload does is interrupted by it.
 */
const SAME_ADDRESS_RELOAD = /Navigation to "([^"]+)" is interrupted by another navigation to "([^"]+)"/;

/**
 * Whether two addresses name the same resource: compared as parsed URLs without the fragment, so
 * `http://host` and `http://host/` match, while the query and `/app` against `/app/` still differ.
 * Two that do not parse match only when written alike.
 */
function sameResource(a: string, b: string): boolean {
  const resource = (u: string) => {
    try {
      const url = new URL(u);
      url.hash = "";
      return url.href;
    } catch {
      return undefined;
    }
  };
  const [x, y] = [resource(a), resource(b)];
  return x !== undefined && y !== undefined ? x === y : a === b;
}

/** `open --wait-server`: the first wait before trying again, and the longest. */
const WAIT_FIRST_MS = 250;
const WAIT_MAX_MS = 2000;

/**
 * Calls `call` again while its result says the connection was refused, waiting 250 ms, then twice
 * as long each time up to 2 s, until `waitMs` from now has passed. The last wait is cut to what is
 * left, so one last try lands at the end of the duration. After a refusal, a try that ran into
 * Chrome's own reload of the same address (`SAME_ADDRESS_RELOAD`, `sameResource`) is one more try
 * too. Returns the last result and how many calls were made.
 */
async function whileRefused(
  call: () => Promise<ToolResult>,
  waitMs: number,
): Promise<{ result: ToolResult; tries: number }> {
  const deadline = Date.now() + waitMs;
  let result = await call();
  let tries = 1;
  let wasRefused = false;
  for (let delay = WAIT_FIRST_MS; ; delay = Math.min(delay * 2, WAIT_MAX_MS)) {
    const text = result.isError === true ? textOf(contentOf(result)) : "";
    const refused = REFUSED.test(text);
    const reload = SAME_ADDRESS_RELOAD.exec(text);
    const again = refused || (wasRefused && reload !== null && sameResource(reload[1]!, reload[2]!));
    wasRefused ||= refused;
    const left = deadline - Date.now();
    if (!again || left <= 0) return { result, tries };
    await new Promise((r) => setTimeout(r, Math.min(delay, left)));
    result = await call();
    tries++;
  }
}

/** Actions that make no tool call. */
const LOCAL: Record<string, { synopsis: string; summary: string }> = {
  session: { synopsis: "", summary: "which session these commands use, who owns it and how it ends" },
  end: { synopsis: "", summary: "end the session now: its tabs stay open and free, the browser keeps running" },
  tools: {
    synopsis: "[--json]",
    summary:
      "the tools a server of the identity started now would list, and the ones it refuses with why; starts nothing",
  },
};

/** The identity's tools as its server would list them to `do`; nothing starts (`identityTools`). */
async function toolList(c: Ctx, id: string, io: Io) {
  if (!identityExists(id, io.env))
    throw new CliError(`browser identity "${id}" does not exist (${c.names.browser} add ${id})`);
  const { identityTools } = await import("../host.js");
  try {
    return await identityTools({ id, env: io.env });
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error));
  }
}

interface JsonSchema {
  type?: string | string[];
  enum?: unknown[];
  anyOf?: JsonSchema[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  minimum?: number;
  maximum?: number;
  default?: unknown;
  description?: string;
}

/** Zod lists a parameter with a default as required; the call may leave it out. */
const needed = (s: JsonSchema, k: string) => s.required?.includes(k) && s.properties?.[k]?.default === undefined;

/** A parameter's type in one line: `"A4" | "Letter"`, `string[]`, `{ top?: string }`, `number (0.1 to 2)`. */
function typeOf(s: JsonSchema): string {
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (s.anyOf) return s.anyOf.map(typeOf).join(" | ");
  if (s.type === "array") return `${typeOf(s.items ?? {})}[]`;
  if (s.properties)
    return `{ ${Object.entries(s.properties)
      .map(([k, v]) => `${k}${needed(s, k) ? "" : "?"}: ${typeOf(v)}`)
      .join(", ")} }`;
  const range = s.minimum !== undefined && s.maximum !== undefined ? ` (${s.minimum} to ${s.maximum})` : "";
  return `${[s.type ?? "any"].flat().join(" | ")}${range}`;
}

/** `call <tool> --help`: the tool's input schema as its server lists it. */
async function toolHelp(c: Ctx, id: string, name: string, io: Io): Promise<number> {
  const { tools, refused } = await toolList(c, id, io);
  const tool = tools.find((t) => t.name === name);
  if (!tool)
    throw new CliError(
      refused.get(name) ?? `${id} has no tool ${name} (\`${c.names.browser} do ${id} tools\` lists them)`,
    );
  const schema = tool.inputSchema as JsonSchema;
  const dflt = (v: JsonSchema) => (v.default === undefined ? "" : `, default ${JSON.stringify(v.default)}`);
  const need = (k: string, v: JsonSchema) => `${needed(schema, k) ? "required" : "optional"}${dflt(v)}`;
  const rows = Object.entries(schema.properties ?? {}).map(
    ([k, v]) => [k, `${typeOf(v)}, ${need(k, v)}. ${v.description ?? ""}`] as const,
  );
  io.out(`${tool.name}: ${String(tool.annotations?.title ?? "")}\n${tool.description ?? ""}\n`);
  io.out(rows.length ? `Parameters:\n${columns(rows, 2, 24)}` : "Parameters: none");
  return Exit.ok;
}

// ---- results ---------------------------------------------------------------------------

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** The sections of an upstream result text (`### Title`, then the body). */
function sections(text: string): Map<string, string> {
  return new Map(sectionList(text));
}

/** The sections of a result text in order, a title that comes twice included. */
function sectionList(text: string): [title: string, body: string][] {
  const parts = text.split(/^### /m);
  const head = parts[0]!.trim();
  const out: [string, string][] = head ? [["", head]] : [];
  for (const part of parts.slice(1)) {
    const nl = part.indexOf("\n");
    out.push([nl < 0 ? part.trim() : part.slice(0, nl).trim(), nl < 0 ? "" : part.slice(nl + 1).trim()]);
  }
  return out;
}

function unfence(body: string): string {
  return body.replace(/^```[a-z]*\n/, "").replace(/\n?```$/, "");
}

function pageOf(parts: Map<string, string>): { url: string; title: string } | null {
  const body = parts.get("Page");
  if (!body) return null;
  const url = /^- Page URL: (.*)$/m.exec(body)?.[1]?.trim() ?? "";
  const title = /^- Page Title: (.*)$/m.exec(body)?.[1]?.trim() ?? "";
  return url || title ? { url, title } : null;
}

/** Upstream's error without the wrapper names and terminal colors. */
function errorText(parts: Map<string, string>, whole: string): string {
  const raw = parts.get("Error") ?? whole;
  return raw
    .replace(ANSI, "")
    .replace(/^(Error: )?browserBackend\.callTool: (Error: )?/, "")
    .replace(/^Error: /, "")
    .trim();
}

/** A next step for the errors a first `do` meets most: a ref from an old snapshot, or text where a ref goes. */
export function errorHint(error: string, browser: string, id: string): string | undefined {
  if (/^Ref \S+ not found/.test(error) || /^No element on the page has the ref /.test(error))
    return `refs change with the page: \`${browser} do ${id} snapshot\` prints the current ones`;
  if (/does not match any elements/.test(error))
    return `pass a ref from \`${browser} do ${id} snapshot\` (like e12), or find one by its text with \`${browser} do ${id} find "<text>"\``;
  return undefined;
}

/**
 * Notes worth a line: a pause by the user (the live view: how long, what changed while the
 * command waited), a dialog, new tabs and downloads, what the tab governor did.
 */
function notesOf(parts: Map<string, string>): string[] {
  const out: string[] = [];
  for (const title of ["Paused by the user", "Modal state", "Events", "Tab governor", "Downloads"]) {
    const body = parts.get(title);
    if (body)
      out.push(
        ...body
          .split("\n")
          .map((l) => l.replace(/^- /, "").trim())
          .filter(Boolean),
      );
  }
  return out;
}

function contentOf(result: ToolResult): ContentItem[] {
  return (Array.isArray(result.content) ? result.content : []) as ContentItem[];
}

function textOf(content: ContentItem[]): string {
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

interface Rendered {
  ok: boolean;
  page: { url: string; title: string } | null;
  result: string | null;
  snapshot: string | null;
  file: string | null;
  notes: string[];
  error: string | null;
  /** Lines for stderr in text mode (besides the error). */
  warnings: string[];
}

function render(
  shape: Shape,
  content: ContentItem[],
  isError: boolean,
  opts: { maxChars: number; out?: string | undefined; identity: string },
): Rendered {
  const whole = textOf(content);
  const parts = sections(whole);
  const base: Rendered = {
    ok: !isError,
    page: pageOf(parts),
    result: null,
    snapshot: null,
    file: null,
    notes: notesOf(parts),
    error: null,
    warnings: [],
  };
  if (isError) return { ...base, error: errorText(parts, whole) };
  const result = parts.get("Result");
  switch (shape) {
    case "snapshot": {
      const snap = parts.get("Snapshot");
      return { ...base, snapshot: snap === undefined ? null : unfence(snap) };
    }
    case "read": {
      let text = result ?? "";
      try {
        const v = JSON.parse(text) as unknown;
        text = typeof v === "string" ? v : JSON.stringify(v);
      } catch {
        /* not JSON: as it came */
      }
      if (opts.maxChars > 0 && text.length > opts.maxChars) {
        const full = text.length;
        text = text.slice(0, opts.maxChars);
        base.warnings.push(`text cut at ${opts.maxChars} of ${full} characters (--max-chars 0 for all)`);
      }
      return { ...base, result: text };
    }
    case "screenshot": {
      const image = content.find((c) => c.type === "image" && c.data);
      if (!image) return { ...base, ok: false, error: "the server returned no image" };
      const ext = image.mimeType === "image/jpeg" ? "jpg" : "png";
      const file = resolve(opts.out ?? join(tmpdir(), `turno-${opts.identity}-${Date.now()}.${ext}`));
      writeFileSync(file, Buffer.from(image.data!, "base64"));
      return { ...base, file };
    }
    case "pdf": {
      // The link is relative to this command's folder (`_meta.cwd`); the file moves to --out.
      const saved = /\]\((.+\.pdf)\)/.exec(result ?? "")?.[1];
      if (!saved) return { ...base, ok: false, error: "the server saved no PDF" };
      const file = resolve(opts.out ?? join(tmpdir(), `turno-${opts.identity}-${Date.now()}.pdf`));
      copyFileSync(resolve(saved), file);
      if (resolve(saved) !== file) rmSync(resolve(saved));
      return { ...base, file };
    }
    case "raw":
      return { ...base, result: whole.replace(ANSI, "") || null };
    default:
      return { ...base, result: result ?? null };
  }
}

/** The sections of a result that frame it, not what the tool returned; the notes are `CALL_NOTES`. */
const FRAMING = new Set(["Ran Playwright code", "Page", "Open tabs"]);

/** Sections that say something about the call, not what it returned: `note:` lines on stderr. */
const CALL_NOTES: ReadonlySet<string> = new Set(["Paused", ...NOTE_HEADINGS]);

/**
 * `call --result-only`: stdout gets what the tool returned and nothing else (its `### Result`
 * sections, or, without one, every section that is neither framing nor a note, unfenced). Notes and
 * errors go to stderr; a non-text item (an image) goes to `--out`, and without it the command fails.
 * A text result with `--out` goes to that file in UTF-8 instead of stdout.
 */
function printResultOnly(io: Io, all: ContentItem[], isError: boolean, tool: string, out?: string): number {
  // A marked note is a note whatever its title; an unmarked section is one only by its title. The
  // server puts its note last (`responseOf`), so only the last item is looked at.
  const last = all[all.length - 1];
  const note = last && markedNote(last) ? last : undefined;
  const content = note ? all.slice(0, -1) : all;
  const whole = textOf(content);
  const parts = sections(whole);
  const list = sectionList(whole);
  const notes = list.filter(([t]) => CALL_NOTES.has(t)).flatMap(([, b]) => b.split("\n"));
  if (note) for (const [, b] of sectionList(note.text ?? "")) notes.push(...b.split("\n"));
  for (const n of notes.map((l) => l.replace(/^- /, "").trim()).filter(Boolean)) io.err(`note: ${n}`);
  if (isError) {
    io.err(`error: ${errorText(parts, whole)}`);
    return Exit.failure;
  }
  const other = content.filter((c) => c.type !== "text");
  if (other.length > (out ? 1 : 0) || other.some((c) => !c.data)) {
    const said = `${other.map((c) => c.mimeType ?? c.type).join(", ")}, not text`;
    io.err(`error: ${tool} returned ${said}: ${out ? "--out saves exactly one image" : "add --out <file> to save it"}`);
    return Exit.failure;
  }
  const results = list.filter(([t]) => t === "Result");
  const result = (results.length ? results : list.filter(([t]) => !FRAMING.has(t) && !CALL_NOTES.has(t)))
    .map(([, body]) => unfence(body))
    .join("\n\n")
    .replace(ANSI, "");
  // The file first: a path that cannot be written fails before anything is printed.
  if (out) {
    const file = resolve(out);
    try {
      writeFileSync(file, other[0] ? Buffer.from(other[0].data!, "base64") : result ? `${result}\n` : "");
    } catch (error) {
      io.err(`error: cannot write ${file}: ${notWritten(error as NodeJS.ErrnoException)}`);
      return Exit.failure;
    }
    if (!other[0]) return Exit.ok;
  }
  if (result) io.out(result);
  return Exit.ok;
}

/** Why a file could not be written, in a few words. */
function notWritten(error: NodeJS.ErrnoException): string {
  const why: Record<string, string> = {
    ENOENT: "its folder does not exist",
    EISDIR: "it is a folder",
    ENOTDIR: "a part of its path is a file, not a folder",
    EACCES: "no permission to write there",
    EPERM: "no permission to write there",
    EROFS: "the disk is read-only",
    ENOSPC: "the disk is full",
  };
  return (error.code && why[error.code]) ?? error.message;
}

function printText(io: Io, r: Rendered, json: boolean, program: string): void {
  if (json) return;
  if (r.page) {
    io.out(`url: ${r.page.url}`);
    if (r.page.title) io.out(`title: ${r.page.title}`);
  }
  if (r.result !== null && r.result !== "") io.out(r.result);
  if (r.file) io.out(`file: ${r.file}`);
  for (const n of r.notes) io.out(`note: ${n}`);
  if (r.snapshot !== null) io.out(r.snapshot);
  for (const w of r.warnings) io.err(`${program}: ${w}`);
  if (r.error) io.err(`error: ${r.error}`);
}

// ---- help --------------------------------------------------------------------------------

const COMMON: FlagSpec = {
  session: { type: "string" },
  timeout: { type: "string" },
  humanize: { type: "string" },
  metrics: { type: "boolean" },
  snapshot: { type: "boolean" },
  ...JSON_FLAG,
};

/** Every action name, for the short form and for completion. */
export const ACTION_NAMES: readonly string[] = [...Object.keys(ACTIONS), ...Object.keys(LOCAL)];

/** The flags of `do`, for completion: the common ones, the transport's, then the actions'. */
function doFlagNames(c: Ctx): string[] {
  return [
    "--session",
    ...Object.keys(c.host.doTransport?.flags ?? {}).map((f) => `--${f}`),
    "--timeout",
    "--snapshot",
    "--json",
    ...new Set(
      Object.values(ACTIONS)
        .flatMap((a) => Object.keys(a.flags ?? {}))
        .map((f) => `--${f}`),
    ),
  ];
}

function doSynopsis(_c: Ctx): string {
  return "<id> <action> [args] [--session <name>] [--json]";
}

/** The `do` subcommand of the group: its help and completion data, and `browserDo`. */
export function doSub(c: Ctx): Sub {
  return {
    summary: "one action on an identity's browser from the shell: open, snapshot, click, type, read...",
    synopsis: doSynopsis(c),
    details: doDetails(c),
    ownHelp: true,
    json: DO_JSON,
    flags: doFlagNames(c),
    run: (args, io) => browserDo(c, args, io),
  };
}

/** An action's summary, with the host's command names. */
function summaryOf(c: Ctx, summary: string): string {
  return summary.replace("<browser>", c.names.browser);
}

/** What `do` says when the host gives no way to reach the identity's server. */
function noTransport(c: Ctx): string {
  return `${c.names.browser} do cannot reach a browser here: run \`turno-browser do <id> <action>\` (through the identity's background server) or \`turno browser do <id> <action>\` (through turno's gateway).`;
}

function doDetails(c: Ctx): string {
  const t = c.host.doTransport;
  const actions = `Actions:
${columns(
  [
    ...Object.entries(ACTIONS).map(
      ([n, a]) => [`${n}${a.synopsis ? ` ${a.synopsis}` : ""}`, summaryOf(c, a.summary)] as const,
    ),
    ...Object.entries(LOCAL).map(([n, a]) => [`${n}${a.synopsis ? ` ${a.synopsis}` : ""}`, a.summary] as const),
  ],
  2,
  40,
)}

Flags can go before or after the action.

Refs (e12, or f3e12 once the tab has gone on to another page or in an iframe) come from the last
snapshot; take a new one after the page changes.
--humanize off|light|full|adaptive|auto runs this command's action at that humanize level
instead of the identity's, with no restart; the next command is back at the identity's.
--metrics prints the CPU the action cost (cpu: lines): the tab's script, layout and style time, its
long tasks, and its renderer process's busy time and JS heap, from Chrome's DevTools Performance
domain; other engines refuse it. A timing: line says where the call spent its time: the checks
before it (guard), the pace's hold, the action, the wait after it (settle), what ran after the call
(observe), the redactor over the result (serialize) and the result's size in tokens.`;
  if (!t) return `${noTransport(c)}\n\n${actions}\n\n${DO_OUTPUT}`;
  return `${t.help.intro}\n\n${actions}\n\n${t.help.session}\n\n${t.help.output}`;
}

function doExamples(c: Ctx): string[] {
  const b = c.names.browser;
  return [
    `${b} do work open https://example.com`,
    `${b} do work snapshot`,
    `${b} do work click e12`,
    `${b} do work type e5 'alice@example.com' --submit`,
    `${b} do work read`,
    `${b} do work screenshot --out page.png`,
    `${b} do work call browser_network_requests --result-only --out requests.log`,
    `${b} do work end`,
  ];
}

function doUsage(c: Ctx): string {
  return `Usage:\n  ${c.names.browser} do ${doSynopsis(c)}\n\n${doDetails(c)}\n\n${examplesBlock(doExamples(c))}`;
}

function actionUsage(c: Ctx, name: string): string {
  const a = ACTIONS[name] ?? LOCAL[name]!;
  // The action is the word after `<browser> do <id>`.
  const at = c.names.browser.split(" ").length + 2;
  const mine = doExamples(c).filter((e) => e.split(" ")[at] === name);
  const tail = name === "tools" ? "" : " [--session <name>] [--json]";
  return `Usage:\n  ${c.names.browser} do <id> ${name}${a.synopsis ? ` ${a.synopsis}` : ""}${tail}\n\n${summaryOf(c, a.summary)}\n\n${examplesBlock(mine.length ? mine : [`${c.names.browser} do work ${name}`])}`;
}

// ---- the command -----------------------------------------------------------------------

const IDENTITY_ID = /^[a-z0-9][a-z0-9_-]*$/;

/** `<browser> do <id> <action> [args]`. */
export async function browserDo(c: Ctx, args: string[], io: Io): Promise<number> {
  const b = c.names.browser;
  const [id, ...words] = args;
  if (id === undefined || id === "--help" || id === "-h" || id === "help") {
    io.out(doUsage(c));
    return Exit.ok;
  }
  const lister = c.names.subject ? `${b} identities` : `${b} list`;
  if (!IDENTITY_ID.test(id) || id.length > 64)
    return fail(`invalid identity "${id}": use lowercase letters, digits, "-" and "_" (${lister} lists them)`);
  // Find the action while keeping the original flag order for the action's parser.
  const flags: FlagSpec = Object.assign(
    {},
    COMMON,
    c.host.doTransport?.flags,
    ...Object.values(ACTIONS).map((a) => a.flags),
  );
  let at = 0;
  while (at < words.length && words[at]?.startsWith("-") && words[at] !== "--help" && words[at] !== "-h") {
    const word = words[at]!;
    const name = word.startsWith("--") ? word.slice(2).split("=", 1)[0]! : "";
    const spec = flags[name];
    if (!spec) return fail(`unknown option ${word.split("=", 1)[0]}`);
    at += spec.type === "string" && !word.includes("=") ? 2 : 1;
  }
  const action = words[at];
  const rest = [...words.slice(0, at), ...words.slice(at + 1)];
  if (action === undefined || action.startsWith("-")) {
    if (action === "--help" || action === "-h") {
      io.out(doUsage(c));
      return Exit.ok;
    }
    return fail(`${c.names.subject}do needs an action: ${b} do ${id} <action> (${ACTION_NAMES.join(", ")})`);
  }
  const act = ACTIONS[action];
  if (!act && !LOCAL[action]) {
    return fail(`unknown action "${action}" (actions: ${ACTION_NAMES.join(", ")}; ${b} do --help)`);
  }
  const help = rest.includes("--help") || rest.includes("-h");
  const actionArgs = words.slice(at + 1);
  if (help && action === "call" && actionArgs[0] !== undefined && !actionArgs[0].startsWith("-"))
    return await toolHelp(c, id, actionArgs[0], io);
  if (help) {
    io.out(actionUsage(c, action));
    return Exit.ok;
  }
  if (action === "tools") {
    const p = parseFlags(rest, JSON_FLAG, 0);
    const { tools, refused } = await toolList(c, id, io);
    if (jsonArg(rest) !== undefined)
      emit(io, p, DO_TOOLS_JSON, { identity: id, tools, refused: [...refused].map(([name, why]) => ({ name, why })) });
    else {
      const titles = tools.map((t) => [t.name, String(t.annotations?.title ?? "")] as const);
      io.out(columns(titles, 0, 40));
      for (const why of refused.values()) io.out(`refused: ${why}`);
    }
    return Exit.ok;
  }
  const transport = c.host.doTransport;
  if (!transport) throw new CliError(noTransport(c));
  const p = parseFlags(rest, { ...COMMON, ...transport.flags, ...(act?.flags ?? {}) }, act ? act.max : 0);
  if (act && p.positionals.length < act.min) return fail(`usage: ${b} do ${id} ${action} ${act.synopsis}`.trimEnd());
  const json = jsonArg(rest) !== undefined;
  const resultOnly = bool(p, "result-only");
  if (resultOnly && json) return fail("--result-only prints the result alone: drop --json");
  if (action === "call" && str(p, "out") !== undefined && !resultOnly)
    return fail("--out on call goes with --result-only");
  const timeoutFlag = str(p, "timeout");
  const timeoutS = timeoutFlag === undefined ? 120 : Number(timeoutFlag);
  if (!(timeoutS > 0)) return fail(`--timeout takes seconds, not "${timeoutFlag}"`);
  const maxChars = int(p, "max-chars") ?? DEFAULT_MAX_CHARS;
  const waitFlag = str(p, "wait-server");
  const waitMs = waitFlag === undefined ? undefined : parseDuration(waitFlag);
  if (waitFlag !== undefined && !waitMs)
    return fail(`--wait-server takes a duration like 30s or 2m, not "${waitFlag}"`);
  const humanize = str(p, "humanize");
  if (humanize !== undefined && !(HUMANIZE_LEVELS as readonly string[]).includes(humanize))
    return fail(`--humanize must be ${HUMANIZE_LEVELS.join(", ")}, not "${humanize}"`);
  // The server reads it from the call's _meta, for this call only (`human-input.ts`).
  const metrics = bool(p, "metrics");
  // `pdf`: the server links the file it saved relative to this command's folder.
  const fields = { humanize, metrics: metrics || undefined, cwd: act?.shape === "pdf" ? process.cwd() : undefined };
  const meta = Object.values(fields).some(Boolean) ? { _meta: defined(fields) } : {};
  // Build the call before anything connects: a bad argument opens no session.
  const call = act ? await act.build(p.positionals, p, c.deps.stdin ?? readStdin) : undefined;
  if (action === "emulate") emulateUnderFull(c, id, p, humanize, io);

  const t = await transport.target(id, p, io, action);
  const head = t.head;
  const blank = { tool: null, ok: true, page: null, snapshot: null, file: null, notes: [], error: null };

  if (action === "session") {
    const { open, lines } = t.describe(io);
    if (json) {
      emit(io, p, DO_JSON, { ...head, session: t.info(open), action, ...blank, result: open ? "open" : "none" });
      return Exit.ok;
    }
    for (const l of lines) io.out(l);
    if (open && t.emulation) io.out(`emulating: ${emulationText(t.emulation())}`);
    return Exit.ok;
  }

  if (action === "end") {
    const ended = await t.end();
    const { name } = t.info(null);
    if (json)
      emit(io, p, DO_JSON, { ...head, session: t.info(null), action, ...blank, result: ended ? "ended" : "none" });
    else {
      io.out(ended ? `ended session ${name} of ${head.identity}` : `no session ${name} of ${head.identity} to end`);
      const note = t.afterEnd?.();
      if (note) io.out(note);
    }
    return Exit.ok;
  }

  const cl = call!;
  const timeout = timeoutS * 1000;
  return await t.session(async (s) => {
    const tool = cl.tool;
    const both = { ...(cl.args._meta as object | undefined), ...("_meta" in meta ? meta._meta : {}) };
    const callArgs = { ...cl.args, ...(Object.keys(both).length ? { _meta: both } : {}) };
    const once = () => s.call(tool, callArgs, timeout);
    const { result, tries } = waitMs ? await whileRefused(once, waitMs) : { result: await once(), tries: 1 };
    const closing = action === "close" && result.isError !== true;
    if (closing) await s.end();
    const content = contentOf(result);
    if (resultOnly) return printResultOnly(io, content, result.isError === true, tool, str(p, "out"));
    const r = render(act!.shape, content, result.isError === true, {
      maxChars,
      out: str(p, "out"),
      identity: id,
    });
    // A server older than browser_read's text ignores `text` and answers with a snapshot; one
    // older than its text on Camoufox refuses it there.
    const older =
      action !== "read"
        ? undefined
        : r.ok && !sections(textOf(content)).has("Result")
          ? "it answered browser_read with a snapshot, not the page's text"
          : !r.ok && textOf(content).includes("browser_read with text: true is not available with the Camoufox engine")
            ? "it does not read the page's text on Camoufox"
            : undefined;
    if (older) {
      r.ok = false;
      r.page = null;
      r.result = null;
      r.error =
        // Only turno-browser has `background`: under turno, a server the user named "background" is
        // an MCP server like any other.
        head.server === "background" && c.names.subject === ""
          ? `the background server of ${id} is from an older turno-browser: ${older}. Restart it with \`${b} background stop ${id}\`; the next command starts the current one`
          : `the server of ${id} is from an older turno-browser: ${older}. Restart it`;
    }
    if (waitMs && !r.ok && REFUSED.test(r.error ?? ""))
      r.error = `nothing answered at ${cl.args.url} for ${waitFlag} (${tries} tries): start the server, or wait longer with --wait-server`;
    if (r.ok && action === "emulate") {
      const set = Object.fromEntries(
        [...Object.keys(MEDIA), "cpu"].flatMap((f) => (str(p, f) ? [[f, str(p, f)!]] : [])),
      );
      const next = Object.fromEntries(Object.entries({ ...s.emulation, ...set }).filter(([, v]) => v !== "default"));
      s.setEmulation?.(next);
      r.result = `emulating: ${emulationText(next)}`;
    }
    // A tab the session moves to gets the media features the session emulates, the others staying as
    // the tab has them, and its CPU rate (none: full speed), so a rate another session left there goes.
    if (r.ok && action === "tabs" && /^(new|select)$/.test(p.positionals[0] ?? "")) {
      const mine = s.emulation && Object.keys(s.emulation).length ? s.emulation : undefined;
      const again = await s.call("browser_emulate_media", mediaArgs({ cpu: "default", ...mine }), timeout);
      if (again.isError && mine) r.warnings.push(`could not emulate ${emulationText(mine)} in this tab`);
      else if (mine) r.notes.push(`emulating: ${emulationText(mine)}`);
    }
    if (r.ok && bool(p, "snapshot") && act!.shape === "page" && !closing) {
      const snap = await s.call("browser_snapshot", {}, timeout).catch(() => undefined);
      const sc = (Array.isArray(snap?.content) ? snap.content : []) as ContentItem[];
      const sr = render("snapshot", sc, snap?.isError === true, { maxChars, identity: id });
      r.snapshot = sr.snapshot;
      if (sr.page) r.page = sr.page;
    }
    // `--metrics`: the server's `### CPU` section, one line each.
    const cpuText = metrics ? sections(textOf(content)).get("CPU") : undefined;
    const cpu = cpuText === undefined ? null : cpuText.split("\n").map((l) => l.replace(/^- /, ""));
    // And where the call spent its time, by phase, which the server puts in the result's `_meta`.
    const timing = metrics ? ((result._meta?.timing as ActionTiming | undefined) ?? null) : null;
    if (json)
      emit(io, p, DO_JSON, {
        ...head,
        session: t.info(s.resumed),
        action,
        tool,
        ok: r.ok,
        page: r.page,
        result: r.result,
        snapshot: r.snapshot,
        file: r.file,
        notes: r.notes,
        error: r.error,
        cpu,
        timing,
      });
    printText(io, r, json, c.names.program);
    if (!json) for (const l of cpu ?? []) io.out(`cpu: ${l}`);
    if (!json && timing) io.out(`timing: ${describeTiming(timing)}`);
    const hint = !json && r.error ? errorHint(r.error, b, id) : undefined;
    if (hint) io.err(`hint: ${hint}`);
    return r.ok ? Exit.ok : Exit.failure;
  });
}
