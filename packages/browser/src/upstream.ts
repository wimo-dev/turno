import { createRequire } from "node:module";
import type { Browser, BrowserContext, Page } from "patchright-core";

/**
 * The parts of the Playwright MCP tool backend in patchright-core that turno-browser uses as a
 * library. They come from the package's own `exports` (`lib/coreBundle`,
 * `lib/utilsBundle`), not from a file path, but they are not documented API: the exact version
 * is pinned and `test/upstream-contract.test.ts` checks every name and signature used here.
 *
 * The types below describe only what turno touches. Everything else stays opaque.
 */

/** Resolved Playwright MCP config (`resolveCLIConfigForMCP`). Only the keys turno reads. */
export interface McpConfig {
  browser: {
    browserName: "chromium" | "firefox" | "webkit";
    isolated?: boolean;
    userDataDir?: string;
    launchOptions: Record<string, unknown> & {
      headless?: boolean;
      channel?: string;
      ignoreDefaultArgs?: boolean | string[];
    };
    contextOptions?: Record<string, unknown>;
    cdpEndpoint?: string;
    remoteEndpoint?: string | ({ endpoint: string; headers?: Record<string, string> } & Record<string, unknown>);
    remoteHeaders?: Record<string, string>;
  };
  extension?: boolean;
  sharedBrowserContext?: boolean;
  capabilities?: string[];
  outputDir?: string;
  skillMode?: boolean;
  timeouts?: { idle?: number; settle?: number };
  /** `snapshot.mode` is read on every call that includes a snapshot (`"full"` or `"none"`). */
  snapshot?: { mode?: string; [key: string]: unknown };
  server: { port?: number; host?: string; allowedHosts?: string[] };
  /** Upstream routes requests on these (`--allowed-origins`, `--blocked-origins`). */
  network?: { allowedOrigins?: string[]; blockedOrigins?: string[]; [key: string]: unknown };
  configFile?: string;
}

/** What the server learns about the client on its first tool call. */
export interface ClientInfo {
  /** First workspace root of the client, or the process cwd. */
  cwd: string;
  clientName: string;
}

/** A tool schema as upstream defines it: `inputSchema` is a zod object of the bundled zod. */
export interface ToolSchema {
  name: string;
  title: string;
  description: string;
  inputSchema: ZodObject;
  type: "input" | "assertion" | "action" | "readOnly";
}

/** The subset of a zod v4 object schema turno calls. */
export interface ZodObject extends ZodType {
  parse(value: unknown): Record<string, unknown>;
  safeParse(value: unknown): { success: true; data: Record<string, unknown> } | { success: false; error: unknown };
  extend(shape: Record<string, ZodType>): ZodObject;
  omit(mask: Record<string, true>): ZodObject;
}

export interface UpstreamTool {
  capability: string;
  schema: ToolSchema;
  skillOnly?: boolean;
}

export interface ToolResult {
  content: ({ type: "text"; text: string } | { type: string; [key: string]: unknown })[];
  isError?: boolean;
  [key: string]: unknown;
}

export interface IdleTimerLike {
  poke(): void;
  dispose(): void;
}

/** One MCP session's view of a browser context: upstream's `BrowserBackend`. */
export interface BrowserBackendInstance {
  initialize(clientInfo: ClientInfo): Promise<void>;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  dynamicTools(): ToolSchemaJson[];
  dispose(): Promise<void>;
  on(event: "dynamictoolschange" | "disconnected", listener: () => void): unknown;
  once(event: "disconnected", listener: () => void): unknown;
}

/** A request of upstream's list, as `browser_network_requests` reads them. */
export interface UpstreamRequest {
  url(): string;
  existingResponse(): UpstreamResponse | null;
  failure(): { errorText: string } | null;
  redirectedTo(): UpstreamRequest | null;
}

interface UpstreamResponse {
  status(): number;
  body(): Promise<unknown>;
}

/** One tab of upstream's `Context` (`tab.ts`). */
export interface UpstreamTab {
  page: Page;
  /** The session's `Context`, whose config the tab reads on every call. */
  context: { config: McpConfig };
  /** Open dialogs and file choosers: while one is open the page runs no script. */
  modalStates(): readonly { type: string }[];
  /** Runs an action and waits for what it started (`action-wait.ts` replaces it). */
  waitForCompletion(callback: () => Promise<unknown>): Promise<void>;
  /** Resolves once the tab has read the page's console messages and requests. */
  _initializedPromise: Promise<unknown>;
  /** The page's requests, in the order `browser_network_requests` numbers them. */
  request(index: number): Promise<UpstreamRequest | undefined>;
  requests(all: boolean): Promise<readonly { index: number; request: UpstreamRequest }[]>;
  /** Runs `action` until it ends or a dialog or file chooser opens. */
  raceAgainstModalStates(action: () => Promise<unknown>): Promise<unknown>;
  /** The tab's line in the tab list: its title (read racing its dialogs), address and state. */
  headerSnapshot(): Promise<unknown>;
  /** Takes each console message and page error: keeps it for results and writes the console log. */
  _handleConsoleMessage(message: unknown): void;
  /** The listeners the tab put on its page (`eventsHelper.addEventListener`), `filechooser` among them. */
  _disposables: { emitter: unknown; eventName: string; handler: (...args: unknown[]) => void }[];
}

/** Upstream's per-session `Context` (`context.ts`), which `BrowserBackend` keeps in `_context`. */
export interface UpstreamContext {
  /** The live trace file prefix, set until browser_stop_tracing runs. */
  _tracing?: { name: string };
  /** Every tab, in the order `browser_tabs` numbers them. */
  tabs(): UpstreamTab[];
  routes(): readonly {
    handler: unknown;
    resourceType?: string;
    abort?: string;
    status?: number;
    body?: string;
    bodyFile?: string;
    upstream?: string;
    allowOrigin?: string;
  }[];
  /** The tab the stock tools act on. */
  currentTab(): UpstreamTab | undefined;
  /**
   * Builds the tab list (every page of the browser context, then each new one) on first use.
   * `"sharing": "tabs"` calls it as soon as a session's view exists, so the view knows every tab.
   */
  ensureBrowserContext(): Promise<unknown>;
  /** Opens a page and makes it the current tab (`browser_tabs` action `new`). */
  newTab(): Promise<UpstreamTab>;
  /**
   * Makes the tab of a page (for each open page when the tab list is built, then on each `page`
   * event). Attach mode wraps it, so a tab is held from the moment it exists (`attach-tabs.ts`).
   */
  _onPageCreated(page: Page, isolatedContext?: string): void;
  /** Points the stock tools at a tab without bringing it to the front (`"sharing": "tabs"`). */
  _setCurrentTab(tab: UpstreamTab | undefined): void;
  /**
   * What upstream passes every text result, written file and session log line through (its own
   * `secrets` config). The host chains its redactor here, so a file a tool writes is redacted too.
   */
  redactSecrets(text: string): string;
  /**
   * The listener it puts on the process's `unhandledRejection` as it is made, and takes off in
   * `dispose` (`rejection-relay.ts` moves it onto one shared listener).
   */
  _onUnhandledRejection?: (reason: unknown) => void;
  /** Takes its listeners off and closes its tabs' handlers; the pages stay open. */
  dispose(): Promise<void>;
  /** Resolves a file the agent named against the workspace, refused outside the allowed folders. */
  workspaceFile(fileName: string, perCallWorkspaceDir?: string): Promise<string>;
  /** Upstream's config: `filePaths` says how a result names a file it wrote. */
  config?: { filePaths?: string };
}

/**
 * The tabs of a `BrowserBackend`, for the tab governor: `initialize` builds the
 * `Context` and keeps it in `_context` (pinned by the contract test). Undefined before that.
 */
export function backendContext(backend: BrowserBackendInstance): UpstreamContext | undefined {
  return (backend as unknown as { _context?: UpstreamContext })._context;
}

/** A tool as it goes out in `tools/list`. */
export interface ToolSchemaJson {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  [key: string]: unknown;
}

interface BrowserBackendCtor {
  new (
    config: McpConfig,
    browserContext: BrowserContext,
    tools: UpstreamTool[],
    options?: { idleTimer?: IdleTimerLike; dispose?: () => Promise<void> },
  ): BrowserBackendInstance;
}

/** What upstream's `createBrowserWithInfo` returns. */
interface UpstreamBrowserInfo {
  browser: Browser;
  ownership: "own" | "attached";
  idleTimer?: IdleTimerLike;
}

/** The server backend factory upstream's `start` serves (one backend per MCP session). */
export interface ServerBackendFactory {
  name: string;
  nameInConfig: string;
  version: string;
  toolSchemas: ToolSchema[];
  create(clientInfo: ClientInfo): Promise<ServerBackend>;
}

export interface ServerBackend {
  initialize?(clientInfo: ClientInfo): Promise<void>;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  dynamicTools?(): ToolSchemaJson[];
  dispose?(): Promise<void>;
  on?(event: "dynamictoolschange", listener: () => void): unknown;
  once(event: "disconnected", listener: () => void): unknown;
}

/** A commander `Command` (the bundled commander), only the calls turno makes. */
interface Command {
  version(text: string): Command;
  name(text: string): Command;
  action(fn: (options: Record<string, unknown>) => Promise<void> | void): Command;
  parseAsync(argv: string[], options: { from: "user" }): Promise<Command>;
  parse(argv: string[], options: { from: "user" }): Command;
  opts(): Record<string, unknown>;
  exitOverride(): Command;
  configureOutput(output: { writeOut(text: string): void; writeErr(text: string): void }): Command;
}

export interface UpstreamTools {
  BrowserBackend: BrowserBackendCtor;
  browserTools: UpstreamTool[];
  filteredTools(config: McpConfig): UpstreamTool[];
  decorateMCPCommand(command: Command): void;
  resolveCLIConfigForMCP(options: Record<string, unknown>, env?: NodeJS.ProcessEnv): Promise<McpConfig>;
  createBrowserWithInfo(
    config: McpConfig,
    clientInfo: ClientInfo,
    cliOptions: Record<string, unknown>,
    bindOptions: { title: string; workspaceDir: string },
  ): Promise<UpstreamBrowserInfo>;
  setupExitWatchdog(): void;
  start(factory: ServerBackendFactory, options: McpConfig["server"]): Promise<void>;
  isProfileLocked(userDataDir: string): boolean;
  outputDir(options: { config: McpConfig; cwd: string }): string;
}

interface CoreBundle {
  tools: UpstreamTools;
  iso: {
    /** The regular expression a route's glob becomes, as `route` and `waitForURL` match it. */
    resolveGlobToRegexPattern(baseURL: string | undefined, glob: string, webSocketUrl?: boolean): string;
  };
  utils: {
    gracefullyProcessExitDoNotHang(code: number): void;
    /** What upstream's exit watchdog awaits before the process exits (stdin closed, SIGTERM). */
    gracefullyCloseSet: Set<() => Promise<void>>;
  };
}

/** A zod schema of the bundled zod, as far as turno tools build one. */
interface ZodType {
  describe(text: string): ZodType;
  optional(): ZodType;
}

/** A string or a number schema, with the checks turno adds to one. */
interface ZodChecked extends ZodType {
  min(n: number, message: string): ZodChecked;
  max(n: number, message: string): ZodChecked;
  regex(pattern: RegExp, message: string): ZodChecked;
  refine(check: (value: string) => boolean, params: { message: string }): ZodType;
}

interface ZodArray extends ZodType {
  min(n: number): ZodArray;
  max(n: number): ZodArray;
}

/** The bundled zod v4: the constructors a turno tool uses, and what the host needs. */
export interface Zod {
  object(shape: Record<string, ZodType>): ZodObject;
  string(): ZodChecked;
  enum(values: readonly [string, ...string[]]): ZodType;
  number(): ZodChecked;
  boolean(): ZodType;
  unknown(): ZodType;
  null(): ZodType;
  array(item: ZodType): ZodArray;
  record(key: ZodType, value: ZodType): ZodType;
  union(options: ZodType[]): ZodType;
  toJSONSchema(schema: ZodObject): Record<string, unknown>;
  ZodError: new (...args: never[]) => Error;
  prettifyError(error: unknown): string;
}

interface UtilsBundle {
  program: Command & { constructor: new () => Command };
  z: Zod;
}

interface PackageJson {
  version: string;
}

const require = createRequire(import.meta.url);

let loaded: { core: CoreBundle; utils: UtilsBundle; version: string } | undefined;

/** Loads the library once. `patchright-core` itself first: its entry runs `lib/bootstrap`. */
export function upstream(): { tools: UpstreamTools; core: CoreBundle; utils: UtilsBundle; version: string } {
  if (!loaded) {
    require("patchright-core");
    loaded = {
      core: require("patchright-core/lib/coreBundle") as CoreBundle,
      utils: require("patchright-core/lib/utilsBundle") as UtilsBundle,
      version: (require("patchright-core/package.json") as PackageJson).version,
    };
  }
  return { tools: loaded.core.tools, ...loaded };
}

/** The in-process Playwright object of the same bundle (so upstream's exit hooks see it). */
export function playwright(): Record<McpConfig["browser"]["browserName"], typeof import("patchright-core").chromium> {
  upstream();
  return require("patchright-core") as Record<
    McpConfig["browser"]["browserName"],
    typeof import("patchright-core").chromium
  >;
}

/**
 * A tool schema as it goes out in `tools/list`, built the way upstream's `toMcpTool` builds it
 * (the contract test compares the whole list with the stock program's).
 */
export function toMcpTool(schema: ToolSchema): ToolSchemaJson {
  const readOnly = schema.type === "readOnly" || schema.type === "assertion";
  return {
    name: schema.name,
    description: schema.description,
    inputSchema: upstream().utils.z.toJSONSchema(schema.inputSchema),
    annotations: {
      title: schema.title,
      readOnlyHint: readOnly,
      destructiveHint: !readOnly,
      openWorldHint: true,
    },
  };
}
