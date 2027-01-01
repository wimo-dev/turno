import type { BrowserContext, Page } from "patchright-core";
import type { UpstreamRequest } from "./upstream.js";
import type { Flow } from "./flows.js";
import type { VerificationFinding, VerificationStep } from "./verify-flow.js";
import { actTool, extractTool, observeTool } from "./act.js";
import type { ActFallback } from "./act-chain.js";
import type { ActModel, Sampler } from "./act-model.js";
import type { OpenDialog } from "./call-watchdog.js";
import type { FamilyDialogWait } from "./tab-titles.js";
import { batchTool } from "./batch.js";
import { type CaptureAccess, captureTool } from "./capture.js";
import { type RewriteAccess, routeRewriteTool } from "./route-rewrite.js";
import { type CaptchaSolver, solveCaptchaTool } from "./captcha.js";
import type { CliSpawn } from "./cli-model.js";
import { requestHumanTool } from "./human-step.js";
import { type VaultAccess, loginTool } from "./login-tool.js";
import { pageScriptTool } from "./page-script-tool.js";
import { passkeyRegisterTool } from "./passkey-register.js";
import { readTool } from "./read-tool.js";
import { type SaveAccess, savePageTool } from "./save-page.js";
import { type FlowRecorder, recordTool } from "./recorder.js";
import { flowsTool, replayTool } from "./replay.js";
import { probeTool, shapeTool } from "./probe-tool.js";
import {
  type ClientInfo,
  type McpConfig,
  type ToolResult,
  type ToolSchema,
  type UpstreamTool,
  type Zod,
  type ZodObject,
  upstream,
} from "./upstream.js";

/**
 * The turno tool registry. A turno tool is listed after the stock Playwright MCP
 * tools and called by the host itself; stock tools keep going to upstream's `BrowserBackend`.
 *
 * Rules, checked when the host starts and by the contract test:
 *
 * - A turno tool never takes the name of an upstream tool, whatever its capability, so a stock
 *   tool name always means the stock tool. An upgrade of patchright-core that adds a
 *   tool with the same name fails the contract test, not a user's session.
 * - Names are unique and match `^[a-z][a-z0-9_]*$`.
 * - The input schema is a zod object of the bundled zod (`turnoZod()`), so `tools/list` renders
 *   it exactly like a stock tool's and arguments are validated the same way.
 */

/** The session's stock tools, for a turno tool that runs them (`browser_batch`). */
export interface StockAccess {
  /** Input schema of each stock tool this session lists. */
  schemas: ReadonlyMap<string, ZodObject>;
  /** A zod error as upstream words it. */
  formatError(error: unknown): string;
  /**
   * Runs a stock tool the way a call of its own runs (tab governor, click diagnosis); with
   * `snapshot: false` the result leaves out the page snapshot an action would add.
   * `fromSecretStore` says the text typed was read from the secret store (a flow replay's
   * `keychain:` parameter), so it may go into a password or one-time code field. `asked` says
   * the agent asked for the step (a batch's, act's or flow's): once the call was answered or
   * cancelled, it does not run, a read included; turno's own captures leave it out and still run.
   */
  call(
    name: string,
    args: Record<string, unknown>,
    options: { snapshot: boolean; fromSecretStore?: boolean; asked?: boolean },
  ): Promise<ToolResult>;
  /** Why a step `name` the agent asked for does not start, once its call was answered or cancelled. */
  ended?(name: string): string | undefined;
  /**
   * URL and title of the current tab, when there is one. While another page of its tab family
   * (a popup it opened, or its opener) shows a dialog, the tab runs no script either, so its title
   * is left empty and `heldBy` says which page shows which dialogs.
   */
  page(): Promise<{ url: string; title: string; heldBy?: { url: string; dialogs: readonly OpenDialog[] } } | undefined>;
  /** The current tab itself (`browser_login` fills it). */
  currentPage(): Page | undefined;
  /**
   * The current tab's own requests, in `browser_network_requests` order (the first is the page
   * itself): what a widget asked for while the page loaded is here, before a solver attaches.
   */
  tabRequests?(): Promise<readonly { request: UpstreamRequest }[]>;
  /**
   * A wait for a dialog in another page of the current tab's family (a popup of the tab, or its
   * opener), which holds the tab's scripts; undefined without a tab. With `own`, a dialog of the
   * tab itself counts too.
   */
  familyDialog?(own?: boolean): FamilyDialogWait | undefined;
  /**
   * The page of the current tab's family that shows a dialog now, the tab itself (`own`) or
   * another, with its dialogs: no script of the tab runs until they are answered.
   */
  shownDialog?(): { url: string; own: boolean; dialogs: readonly OpenDialog[] } | undefined;
  /**
   * Why the session's browser calls are held right now (the user paused the agent in the live
   * view), or undefined. A tool that runs several steps stops before its next one.
   */
  held?(): string | undefined;
}

interface TurnoToolContext {
  config: McpConfig;
  clientInfo: ClientInfo;
  /** The session's browser context; launched on demand for a tool with `browser: true`. */
  browserContext?: BrowserContext;
  signal?: AbortSignal;
  /**
   * The client session mcpd relays this call for (`_meta["io.turno/session"]`): an
   * opaque id, the same for every call of one agent session and different for every other.
   * Undefined when the call did not come through mcpd.
   */
  session?: string;
  /** The session's stock tools; set by the host for a tool with `browser: true`. */
  stock?: StockAccess;
  /** The identity's vault, its redactor and guard; set by the host when it serves an identity. */
  vault?: VaultAccess;
  /** The session's flow recorder; set by the host when it serves an identity. */
  recorder?: FlowRecorder;
  verifyFlow?: (flow: Flow, entries: readonly VerificationStep[]) => Promise<VerificationFinding[]>;
  /**
   * How a flow types a sensitive or secret-store value into `page` (`type` is the step's stock
   * call): the page is held like a page browser_login filled, a recording or the live view stops
   * showing it, and the step acts on that page only, or fails without typing once it closed or
   * showed another document. Set by the host when it serves an identity.
   */
  typeSecret?: (page: Page | undefined, type: () => Promise<ToolResult>) => Promise<ToolResult>;
  /** MCP sampling, routed to the calling session; set when the client offers it. */
  sample?: Sampler;
  /** The engine running the browser ("chrome", "lightpanda", "attach"), once it runs. */
  engine?: string;
  /** Providers that replace the configured ones (tests inject fakes). */
  providers?: Providers;
  /** What the server's environment offers natural language actions, resolved when it started. */
  actFallback?: ActFallback;
  capture?: CaptureAccess; // set by the host for browser_capture
  save?: SaveAccess; // set by the host for browser_save_page
  rewrite?: RewriteAccess; // set by the host for browser_route_rewrite
  /** Runs a person step on the session's tab (`browser_request_human`); set by the host for it. */
  human?: (params: Record<string, unknown>) => Promise<ToolResult>;
}

/** Stand-ins for the opt-in providers: a model for natural language actions, a captcha solver. */
export interface Providers {
  model?: ActModel;
  solver?: CaptchaSolver;
  /** The fetch the provider adapters use. */
  fetch?: typeof fetch;
  /** What the environment offers natural language actions, instead of this machine's. */
  actFallback?: ActFallback;
  /** Runs a subscription CLI, instead of spawning it. */
  spawn?: CliSpawn;
}

export interface TurnoTool {
  schema: ToolSchema;
  /** True (the default) when the tool needs the browser: the host launches it first. */
  browser?: boolean;
  /** The capability that lists it, as a stock tool's: left out with it. */
  capability?: string;
  handle(context: TurnoToolContext, params: Record<string, unknown>): Promise<ToolResult>;
}

/** The tools turno adds to every session. */
export const TURNO_TOOLS: readonly TurnoTool[] = [
  batchTool(),
  readTool(),
  loginTool(),
  passkeyRegisterTool(),
  recordTool(),
  replayTool(),
  flowsTool(),
  probeTool(),
  shapeTool(),
  requestHumanTool(),
  captureTool(),
  savePageTool(),
  routeRewriteTool(),
];

/** The natural language action tools, listed when `act-chain.ts` finds a model for them. */
export const ACT_TOOL_NAMES: readonly string[] = ["browser_act", "browser_extract", "browser_observe"];

/**
 * The tools an identity lists only when their feature has something to answer: natural language
 * actions when a model is found (`act-chain.ts`), captcha solving when a solver key is configured
 * (`captcha.ts`), scripts in the page's own context when the server's environment asks for them
 * (`page-script-tool.ts`). Without one they are not listed at all.
 */
export function optInTools(on: { act: boolean; captcha: boolean; pageScripts?: boolean }): TurnoTool[] {
  return [
    ...(on.act ? [actTool(), extractTool(), observeTool()] : []),
    ...(on.captcha ? [solveCaptchaTool()] : []),
    ...(on.pageScripts ? [pageScriptTool()] : []),
  ];
}

/** Every opt-in tool, for the name checks (contract test). */
export function allOptInTools(): TurnoTool[] {
  return optInTools({ act: true, captcha: true, pageScripts: true });
}

/** The zod of the bundle, to build a turno tool's `inputSchema` with. */
export function turnoZod(): Zod {
  return upstream().utils.z;
}

const NAME = /^[a-z][a-z0-9_]*$/;

/** Throws when a turno tool would shadow an upstream tool or another turno tool. */
export function checkTurnoTools(turno: readonly TurnoTool[], upstreamTools: readonly UpstreamTool[]): void {
  const stock = new Set(upstreamTools.map((t) => t.schema.name));
  const seen = new Set<string>();
  for (const tool of turno) {
    const name = tool.schema.name;
    if (!NAME.test(name)) throw new Error(`turno tool name "${name}" must match ${NAME}`);
    if (stock.has(name)) throw new Error(`turno tool "${name}" has the name of a Playwright MCP tool`);
    if (seen.has(name)) throw new Error(`turno tool "${name}" is registered twice`);
    seen.add(name);
  }
}

/** Upstream's argument error, word for word, for a turno tool. */
export function parseArguments(
  tool: TurnoTool,
  args: Record<string, unknown>,
): { params: Record<string, unknown> } | { error: string } {
  const { z } = upstream().utils;
  const schema: ZodObject = tool.schema.inputSchema;
  const { _meta: _ignored, ...rest } = args;
  try {
    return { params: schema.parse(rest) };
  } catch (error) {
    if (error instanceof z.ZodError)
      return { error: `Invalid arguments for tool "${tool.schema.name}":\n${z.prettifyError(error)}` };
    throw error;
  }
}
