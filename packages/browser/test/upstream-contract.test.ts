import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TUNING_FLAGS, buildArgv } from "../src/argv.js";
import { UNSAFE_SWIFTSHADER } from "../src/chrome-features.js";
import { createEngine } from "../src/engine.js";
import { mcpOptionWarnings } from "../src/host.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { LATER_CHANGE } from "../src/click-follow.js";
import { mcpEntryPath } from "../src/patchright.js";
import { TURNO_TOOLS, checkTurnoTools } from "../src/tools.js";
import { BACKGROUND_SWITCHES } from "../src/tuning.js";
import { upstream } from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";
import { DEFAULT_CAPS, DEFAULT_TOOL_NAMES } from "./helpers/upstream-tools.js";

/**
 * What turno-browser relies on in the Playwright MCP program bundled in patchright-core.
 * An upgrade that changes any of it fails here, not in a user's
 * session: the tool names agents see, the config keys and precedence of the generated
 * `--config`, the idle timer that honors `timeouts.idle` even when headed, the exit watchdog,
 * and the library entry points the host uses in place of the stock program.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const bundlePath = join(dirname(mcpEntryPath()), "..", "coreBundle.js");
const bundleSource = readFileSync(bundlePath, "utf8");

/** The source of one top-level function of the bundle (its body ends at the next "}" alone on a line). */
function bundleFunction(name: string): string {
  const start = bundleSource.search(new RegExp(`^(async )?function ${name}\\(`, "m"));
  expect(start, `function ${name} in the bundle`).toBeGreaterThanOrEqual(0);
  return bundleSource.slice(start, bundleSource.indexOf("\n}\n", start) + 2);
}

/** The source of a class assigned in the bundle, from its marker to the next `};` at its indent. */
function bundleClass(marker: string): string {
  const start = bundleSource.indexOf(marker);
  expect(start, marker).toBeGreaterThanOrEqual(0);
  return bundleSource.slice(start, bundleSource.indexOf("\n    };\n", start) + 7);
}

async function listToolsOver(args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: env as Record<string, string>,
    cwd,
    stderr: "pipe",
  });
  const client = new Client({ name: "contract", version: "0.0.0" });
  await client.connect(transport);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

interface McpTools {
  resolveCLIConfigForMCP(
    options: Record<string, unknown>,
    env?: NodeJS.ProcessEnv,
  ): Promise<{ timeouts: { idle?: number }; configFile?: string }>;
  createBrowserWithInfo: (...args: unknown[]) => unknown;
  setupExitWatchdog: () => void;
}
const tools = (createRequire(import.meta.url)(bundlePath) as { tools: McpTools }).tools;
const lib = () => upstream().tools;

it("names ignored MCP options in startup warnings", () => {
  const options = { bind: "work", ignoreRoots: true, allowedHosts: ["localhost"] };
  expect(mcpOptionWarnings(options)).toEqual([
    expect.stringContaining("--bind"),
    expect.stringContaining("--ignore-roots"),
  ]);
  expect(mcpOptionWarnings(options, { background: true })).toContainEqual(expect.stringContaining("--allowed-hosts"));
  expect(mcpOptionWarnings({ sandbox: false }, { engine: "attach" })).toEqual([
    expect.stringContaining("--no-sandbox"),
  ]);
  expect(mcpOptionWarnings({}, { background: true })).toEqual([]);
});

/** The tools a default `turno-browser-mcp` serves, in the order it lists them. */
/** The turno tools, listed after the stock ones. */
const TURNO_NAMES = [
  "browser_batch",
  "browser_read",
  "browser_login",
  "browser_passkey_register",
  "browser_record",
  "browser_replay",
  "browser_flows",
  "browser_probe",
  "browser_shape",
  "browser_request_human",
  "browser_capture",
  "browser_save_page",
  "browser_route_rewrite",
];

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => {
  vi.unstubAllEnvs();
  sb.cleanup();
});

describe("upstream contract (patchright-core 1.66.1)", () => {
  it("pins the version this contract was written against", () => {
    const version = JSON.parse(readFileSync(join(dirname(bundlePath), "..", "package.json"), "utf8")).version;
    expect(version).toBe("1.66.1");
  });

  it("serves exactly these tools", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--identity", "contract"],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "contract", version: "0.0.0" });
    await client.connect(transport);
    try {
      const { tools: listed } = await client.listTools();
      // The stock tools in upstream's order, then turno's.
      expect(listed.map((t) => t.name)).toEqual([...DEFAULT_TOOL_NAMES, ...TURNO_NAMES]);
    } finally {
      await client.close();
    }
  });

  it("reads timeouts.idle from the generated config, and lets --idle-timeout and the env win", async () => {
    const built = buildArgv(["--identity", "contract"], { env: { ...sb.env, TURNO_BROWSER_IDLE: "2s" } });
    const file = sb.write("cfg/mcp-config.json", JSON.stringify(built.config?.data));
    const fromFile = await tools.resolveCLIConfigForMCP({ config: file }, {});
    expect(fromFile.timeouts.idle).toBe(2000);
    expect(fromFile.configFile).toBe(file);
    expect((await tools.resolveCLIConfigForMCP({ config: file, idleTimeout: 0 }, {})).timeouts.idle).toBe(0);
    expect(
      (await tools.resolveCLIConfigForMCP({ config: file }, { PLAYWRIGHT_MCP_IDLE_TIMEOUT: "5000" })).timeouts.idle,
    ).toBe(5000);
  });

  it("starts the idle timer from timeouts.idle whatever the headless setting", () => {
    // Headless gets a one hour default; headed gets none unless the config sets one.
    expect(tools.createBrowserWithInfo.toString()).toContain(
      "createIdleTimer(config, info.ownership, () => info.browser.close()",
    );
    const src = bundleFunction("createIdleTimer");
    expect(src).toMatch(/const idleTimeout = config\.timeouts\?\.idle \?\? \(/);
    expect(src).toContain("new IdleTimer(idleTimeout, onIdle)");
  });

  it("closes the browser when stdin closes or on SIGINT and SIGTERM, within 15 seconds", () => {
    const src = tools.setupExitWatchdog.toString();
    expect(src).toMatch(/process\.stdin\.on\("close"/);
    expect(src).toMatch(/process\.on\("SIGTERM"/);
    expect(src).toMatch(/setTimeout\(\(\) => \(0, import_bootstrap\d*\.processExit\)\(0\), 15e3\)/);
  });

  it("serves exactly the tool definitions of the stock program (names, schemas, annotations)", async () => {
    // With no --caps the host lists the default capabilities, so stock gets them by name.
    for (const [caps, stockCaps] of [
      [[], ["--caps", DEFAULT_CAPS.join(",")]],
      [
        ["--caps", "vision,pdf,devtools"],
        ["--caps", "vision,pdf,devtools"],
      ],
    ]) {
      // browser_route_rewrite is of the network capability, which the second list leaves out.
      const turnoNames = TURNO_NAMES.filter((n) => n !== "browser_route_rewrite" || !caps!.length);
      const host = await listToolsOver([bin, "--identity", "contract", ...caps!], sb.env, sb.home);
      const stock = await listToolsOver(
        [mcpEntryPath(), "--browser", "chrome", "--user-data-dir", join(sb.home, "stock"), ...stockCaps!],
        sb.env,
        sb.home,
      );
      expect(host.length).toBeGreaterThanOrEqual(25 + turnoNames.length);
      // browser_pdf_save takes Chrome's print options besides upstream's filename (`pdf-tool.ts`).
      const tools = host as { name: string; inputSchema: { properties: object } }[];
      const pdf = tools.find((t) => t.name === "browser_pdf_save")!;
      const { filename, ...options } = pdf.inputSchema.properties as Record<string, unknown>;
      expect(Object.keys(options)).toContain("pageRanges");
      pdf.inputSchema.properties = { filename };
      // browser_click takes `follow` and `closePrevious` besides upstream's, and its description
      // says a later change may not be in the result (`click-follow.ts`).
      const click = tools.find((t) => t.name === "browser_click")! as (typeof tools)[number] & { description: string };
      expect(click.description.endsWith(LATER_CHANGE)).toBe(true);
      click.description = click.description.slice(0, -LATER_CHANGE.length);
      const { follow, closePrevious, ...clickStock } = click.inputSchema.properties as Record<string, unknown>;
      expect(follow).toBeDefined();
      expect(closePrevious).toBeDefined();
      click.inputSchema.properties = clickStock;
      // browser_route leaves out the two fields turno refuses (`withoutRefusedRouteFields`).
      const stockRoute = (stock as typeof tools).find((t) => t.name === "browser_route");
      if (!caps!.length) expect(stockRoute).toBeDefined();
      if (stockRoute) {
        const { upstream, allowOrigin, ...routeKept } = stockRoute.inputSchema.properties as Record<string, unknown>;
        expect(upstream).toBeDefined();
        expect(allowOrigin).toBeDefined();
        expect(Object.keys(tools.find((t) => t.name === "browser_route")!.inputSchema.properties)).toEqual(
          Object.keys(routeKept),
        );
        stockRoute.inputSchema.properties = routeKept;
      }
      expect(host.slice(0, host.length - turnoNames.length)).toEqual(stock);
      expect(host.slice(-turnoNames.length).map((t) => (t as { name: string }).name)).toEqual(turnoNames);
    }
  });

  it("serves the same tools over HTTP with --port, through upstream's HTTP server", async () => {
    const { spawn } = await import("node:child_process");
    // A temporary profile is made under TMPDIR and removed when the server exits on SIGTERM.
    const env = { ...sb.env, TMPDIR: sb.home };
    const child = spawn(process.execPath, [bin, "--port", "0"], {
      env,
      cwd: sb.home,
      stdio: ["pipe", "ignore", "pipe"],
    });
    const exited = new Promise((r) => child.once("exit", r));
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let err = "";
        child.stderr.on("data", (d: Buffer) => {
          err += d.toString();
          const m = /Listening on (http:\/\/\S+)/.exec(err);
          if (m) resolve(m[1]!);
        });
        child.once("exit", () => reject(new Error(`exited: ${err}`)));
      });
      const client = new Client({ name: "contract", version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
      const { tools: listed } = await client.listTools();
      expect(listed.map((t) => t.name)).toEqual([...DEFAULT_TOOL_NAMES, ...TURNO_NAMES]);
      expect(client.getServerVersion()?.name).toBe("turno-browser");
      await client.close();
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  });

  it("exports the library entry points the host uses, with these arities", () => {
    const { tools: lib, utils } = upstream();
    const arity: Record<string, number> = {
      decorateMCPCommand: 1,
      resolveCLIConfigForMCP: 2,
      filteredTools: 1,
      createBrowserWithInfo: 4,
      setupExitWatchdog: 0,
      start: 1,
      isProfileLocked: 1,
      outputDir: 1,
    };
    for (const [name, n] of Object.entries(arity)) {
      expect(typeof (lib as unknown as Record<string, unknown>)[name], name).toBe("function");
      expect((lib as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!.length, name).toBe(n);
    }
    expect(Array.isArray(lib.browserTools)).toBe(true);
    expect(typeof lib.BrowserBackend).toBe("function");
    for (const method of ["initialize", "callTool", "dynamicTools", "dispose"]) {
      expect(typeof (lib.BrowserBackend.prototype as Record<string, unknown>)[method], method).toBe("function");
    }
    expect(typeof utils.program.constructor).toBe("function");
    for (const fn of ["object", "string", "toJSONSchema", "prettifyError"] as const)
      expect(typeof utils.z[fn], fn).toBe("function");
    expect(typeof upstream().core.utils.gracefullyProcessExitDoNotHang).toBe("function");
  });

  it("lets the host replace the action of upstream's program and keep its options", async () => {
    const { tools: lib, utils } = upstream();
    const program = new utils.program.constructor().name("Playwright MCP");
    lib.decorateMCPCommand(program);
    let seen: Record<string, unknown> | undefined;
    program.action((options) => {
      seen = options;
    });
    await program.parseAsync(["--headless", "--caps", "vision,pdf", "--idle-timeout", "5"], { from: "user" });
    expect(seen).toMatchObject({ headless: true, caps: ["vision", "pdf"], idleTimeout: 5 });
  });

  it("runs stock tools through BrowserBackend with the idle timer and dispose callback the host passes", () => {
    const src = lib().BrowserBackend.toString();
    expect(src).toMatch(/constructor\(config, browserContext, tools, options = \{\}\)/);
    expect(src).toMatch(/this\._disposeCallback = options\.dispose;/);
    expect(src).toMatch(/this\._idleTimer = options\.idleTimer;/);
    expect(src).toMatch(/async callTool\(name, rawArguments = \{\}, signal\) \{\n\s*this\._idleTimer\?\.poke\(\);/);
    expect(src).toMatch(/this\.emit\("disconnected"\)/);
    expect(src).toMatch(/onWebMCPToolsChanged: \(\) => this\.emit\("dynamictoolschange"\)/);
  });

  it("pins the browser_route decisions used by fallsThrough", () => {
    const route = bundleSource.slice(bundleSource.indexOf('name: "browser_route"'));
    const respond = route.slice(
      route.indexOf("const respond = async"),
      route.indexOf("const entry = {", route.indexOf("const respond = async")),
    );
    expect(respond.match(/^          if .*/gm)?.map((line) => line.trim())).toEqual([
      "if (params2.abort) {",
      "if (params2.upstream === void 0 && (params2.status !== void 0 || params2.body !== void 0 || bodyFile !== void 0)) {",
      "if (addHeaders) {",
      "if (removeHeaders) {",
      "if (params2.upstream !== void 0 || corsHeaders && context.isOriginAllowed(route2.request().url())) {",
    ]);
    expect(respond).toMatch(/await route2\.fallback\(\{ headers \}\);\s*\};\s*$/);
    expect(route).toMatch(
      /if \(params2\.resourceType && route2\.request\(\)\.resourceType\(\) !== params2\.resourceType\) \{\s*await route2\.fallback\(\);\s*return;\s*\}\s*\+\+entry\.hits;/,
    );
  });

  it("launches a persistent browser the way the chrome engine copies (createPersistentBrowser)", () => {
    const src = bundleFunction("createPersistentBrowser");
    expect(src).toContain("if (await isProfileLocked5Times(userDataDir))");
    expect(src).toMatch(
      /const launchOptions = \{\s*tracesDir,\s*\.\.\.config\.browser\.launchOptions,\s*\.\.\.config\.browser\.contextOptions,\s*handleSIGINT: false,\s*handleSIGTERM: false,/,
    );
    expect(src).toMatch(/ignoreDefaultArgs: configIgnoreDefaultArgs === true \? true : \[\s*"--disable-extensions",/);
    expect(src).toContain("await browserType.launchPersistentContext(userDataDir, launchOptions)");
    // The default switch the chrome engine drops outside macOS (`engine.ts`).
    expect(bundleSource).toContain(`"${UNSAFE_SWIFTSHADER}",`);
    expect(bundleFunction("computeTracesDir")).toContain('outputDir({ config, cwd: clientInfo.cwd }), "traces")');
    expect(bundleFunction("createBrowser")).toContain(
      "await browser.bind(bindOptions.title, { workspaceDir: bindOptions.workspaceDir })",
    );
    expect(bundleFunction("createIdleTimer")).toContain(
      'ownership === "own" && config.browser.launchOptions.headless ? defaultIdleTimeout : void 0',
    );
  });

  it.skipIf(chromeUnavailable())("keeps the second isolated session alive after the first closes", async () => {
    const config = await lib().resolveCLIConfigForMCP({ browser: "chrome", headless: true, isolated: true }, {});
    // The browser registry runs in this process, outside the launched browser.
    vi.stubEnv("HOME", sb.home);
    vi.stubEnv("XDG_CACHE_HOME", join(sb.home, ".cache"));
    config.browser.launchOptions.env = chromeEnv(sb.env);
    const engine = createEngine(config);
    const clientInfo = { cwd: sb.home, clientName: "shared" };
    const launch = () => engine.launch({ config, clientInfo, cliOptions: {}, title: clientInfo.clientName });
    const first = await launch();
    try {
      const second = await launch();
      try {
        expect(second.context).not.toBe(first.context);
        expect(second.context.browser()).toBe(first.context.browser());
        await first.close();
        expect(await (await second.context.newPage()).title()).toBe("");
      } finally {
        await second.close();
      }
      expect(second.isOpen()).toBe(false);
    } finally {
      await first.close();
    }
  });

  it("serves sessions the way the host copies (program.ts, server.ts)", () => {
    const program = bundleFunction("decorateMCPCommand");
    expect(program).toContain("setupExitWatchdog();");
    expect(program).toContain("const config = await resolveCLIConfigForMCP(options);");
    expect(program).toContain("const useSharedBrowser = config.sharedBrowserContext || config.browser.isolated;");
    expect(program).toContain("return new BrowserBackend(config, browserContext, tools, {");
    expect(program).toContain(
      "const { shared, browser, ownership, idleTimer } = await acquireSharedBrowser(clientInfo);",
    );
    expect(program).toContain("const browserContext = await browser.newContext(config.browser.contextOptions);");
    expect(program).toContain("await start(factory, config.server);");
    const server = bundleFunction("createServer");
    expect(server).toContain("capabilities: {\n      tools: { listChanged: true }");
    expect(server).toContain('content: [{ type: "text", text: "### Error\\n" + String(error) }],');
    expect(bundleFunction("toMcpTool")).toContain("inputSchema: zod.toJSONSchema(tool.inputSchema),");
    expect(bundleFunction("start")).toContain("if (options.port === void 0) {");
  });

  it("keeps each session's tabs where the tab governor reads them", () => {
    const backend = lib().BrowserBackend.toString();
    expect(backend).toMatch(/this\._context = new Context\(this\._browserContext, \{/);
    const context = bundleSource.slice(
      bundleSource.indexOf("    Context = class {"),
      bundleSource.indexOf("// packages/playwright-core/src/tools/backend/response.ts"),
    );
    expect(context).toMatch(/\n {6}tabs\(\) \{\n {8}return this\._tabs;/);
    expect(context).toMatch(/\n {6}currentTab\(\) \{\n {8}return this\._currentTab;/);
    expect(context).toContain("const tab2 = new Tab(this, page, isolatedContext, (tab3) => this._onPageClosed(tab3));");
    // "sharing": "tabs" points each session's backend at its own tab with these.
    expect(context).toMatch(
      /\n {6}_setCurrentTab\(tab2\) \{\n {8}if \(this\._currentTab === tab2\)\n {10}return;\n {8}this\._currentTab = tab2;/,
    );
    expect(context).toMatch(/\n {6}async newTab\(isolatedContext\) \{[\s\S]*?return this\._currentTab;/);
    expect(context).toContain("async ensureBrowserContext(isolatedContext) {");
    // Upstream adopts the next page when a backend has no current tab, and a neighbour on close.
    expect(context).toContain("if (!this._currentTab)\n          this._setCurrentTab(tab2);");
    expect(context).toContain("this._setCurrentTab(this._tabs[Math.min(index, this._tabs.length - 1)]);");
    // Each Context's own process listener, which rejection-relay.ts moves onto a shared one.
    expect(context).toContain('process.on("unhandledRejection", this._onUnhandledRejection);');
    expect(context).toMatch(
      /async dispose\(\) \{\n {8}process\.off\("unhandledRejection", this\._onUnhandledRejection\);/,
    );
    // The rejection worker-report-race.ts names: the frames it matches, and the path that raises it.
    expect(bundleSource).toContain(
      "registerDispatcher(dispatcher) {\n        assert(!this._dispatcherByGuid.has(dispatcher._guid));",
    );
    expect(bundleSource).toContain("const reportServiceWorker = () => {");
    expect(bundleSource).toContain(
      '(serviceWorker) => this._dispatchEvent("serviceWorker", { worker: new WorkerDispatcher(this, serviceWorker) })',
    );
    // Disposing a session's backend leaves the pages of the shared browser context open.
    expect(context).toMatch(
      /async dispose\(\) \{[\s\S]*?for \(const tab2 of this\._tabs\)\n {10}await tab2\.dispose\(\);/,
    );
    expect(bundleSource).toContain(
      "async dispose() {\n        await disposeAll(this._disposables);\n        this._consoleLog.stop();\n      }",
    );
    expect(bundleSource).toMatch(
      /Tab = class _Tab extends import_events\d+\.EventEmitter \{\n {6}constructor\(context, page, isolatedContext, onPageClose\) \{[\s\S]*?this\.page = page;/,
    );
  });

  it("leaves the person's tabs in attach mode where attach-tabs.ts and noDefaults reach them", () => {
    // Each tab's listeners are kept in `_disposables`; the file chooser one is a plain page listener.
    expect(bundleSource).toContain(
      'eventsHelper.addEventListener(p, "console", (message) => this._handlePageConsoleMessage(message)),',
    );
    expect(bundleSource).toContain("this._handleConsoleMessage(consoleMessage);");
    expect(bundleSource).toContain("const consoleMessage = messageToConsoleMessage(message);");
    expect(bundleSource).toContain(
      'eventsHelper.addEventListener(p, "pageerror", (error) => this._handleConsoleMessage(pageErrorToConsoleMessage(error))),',
    );
    expect(bundleSource).toContain('eventsHelper.addEventListener(p, "filechooser", (chooser) => {');
    expect(bundleSource).toContain("return { emitter, eventName, handler, dispose: async () => {");
    // Every tab is made in `_onPageCreated`: the open pages when the tab list is built, then each new one.
    expect(bundleSource).toContain(
      "_onPageCreated(page, isolatedContext) {\n        const tab2 = new Tab(this, page, isolatedContext, (tab3) => this._onPageClosed(tab3));",
    );
    expect(bundleSource).toContain(
      "for (const page of browserContext.pages())\n          this._onPageCreated(page, isolatedContext);",
    );
    expect(bundleSource).toContain(
      'eventsHelper.addEventListener(browserContext, "page", (page) => this._onPageCreated(page, isolatedContext))',
    );
    // A new tab reads the messages Chrome kept for its page through `_handleConsoleMessage`, after an await.
    expect(bundleSource).toContain(
      "async _initialize() {\n        for (const message of await _Tab.collectConsoleMessages(this.page))\n          this._handleConsoleMessage(message);",
    );
    // The console log is written from `_handleConsoleMessage` only.
    expect(bundleSource).toContain("this._consoleLog.appendLine(wallTime, message.toString());");
    expect(bundleSource).toMatch(/_handleConsoleMessage\(message\) \{\n\s+const wallTime = message\.timestamp;/);
    // With no file chooser listener left, Playwright stops intercepting the page's file chooser.
    expect(bundleSource).toContain(
      "off(event, listener) {\n        super.off(event, listener);\n        if (!this.listenerCount(event))\n          this._updateSubscription(event, false);",
    );
    // `noDefaults` on a CDP connection: no download behavior and no media emulation on the default context.
    expect(bundleSource).toContain('...options.noDefaults ? { acceptDownloads: "internal-browser-default" } : {}');
    expect(bundleSource).toContain("if (!skipDefaultOverrides) promises2.push(this._updateEmulateMedia());");
    // A navigation that starts a download fails this way when Playwright hears of no download.
    expect(bundleSource).toContain('if (!e.message.includes("Download is starting")) {');
  });

  it("lets the host mask sensitive fields and redact what a tool writes, where it hooks in", () => {
    // Every text result, written file and session log line passes the context's redactSecrets.
    expect(bundleSource).toContain("const text2 = sanitizeUnicode(this._context.redactSecrets(serializedText));");
    expect(bundleSource).toMatch(
      /await import_fs\d+\.default\.promises\.writeFile\(resolvedFile\.fileName, this\._context\.redactSecrets\(data\), "utf-8"\);/,
    );
    // The snapshot of a result comes from the page's own ariaSnapshot, which the host wraps.
    expect(bundleSource).toContain('await this.page.ariaSnapshot({ mode: "ai", depth, boxes })');
    expect(bundleSource).toContain('await this.page.ariaSnapshotJSON({ mode: "ai", depth, boxes })');
    // Each element keeps its ref, which the host reads to mask that line.
    expect(bundleSource).toContain("element._ariaRef = ariaRef;");
    // Request details list one header per line, as network-redact.ts reads them.
    expect(bundleSource).toContain("lines.push(`    ${k}: ${v}`);");
  });

  it("resolves and writes the files a tool writes where workspace-files.ts takes them over", () => {
    expect(bundleSource).toContain("async resolveClientOutputFile(template, title) {");
    expect(bundleSource).toContain("fileName = await this.resolveClientFilename(template.suggestedFilename);");
    expect(bundleSource).toContain("this._clientWorkspace = options?.relativeTo ?? context.options.cwd;");
    // `guardedWrites` replaces this write, line for line but for the open.
    expect(bundleSource).toMatch(
      /async _writeFile\(resolvedFile, data\) \{\n\s+if \(typeof data === "string"\)\n\s+await import_fs\d+\.default\.promises\.writeFile\(resolvedFile\.fileName, this\._context\.redactSecrets\(data\), "utf-8"\);\n\s+else if \(data\)\n\s+await import_fs\d+\.default\.promises\.writeFile\(resolvedFile\.fileName, data\);\n\s+this\._writtenFiles\.add\(import_path\d+\.default\.resolve\(resolvedFile\.fileName\)\);\n\s+\}/,
    );
    expect(bundleSource).toContain(
      "handle = (params2, response3) => tool.handle(context, params2, response3, signal);",
    );
  });

  it("leaves background switches to the host and honors focusControl", () => {
    const switches = bundleSource.slice(
      bundleSource.indexOf("chromiumSwitches = (options) => ["),
      bundleSource.indexOf("chromiumSwitches = (options) => [") + 3000,
    );
    expect(switches).toContain("--disable-background-networking");
    for (const flag of BACKGROUND_SWITCHES) expect(switches).not.toContain(`"${flag}"`);
    expect(bundleSource).toContain(
      'if (this._isMainFrame() && !this._crPage._browserContext._options.focusControl)\n            promises2.push(this._client.send("Emulation.setFocusEmulationEnabled", { enabled: true }));',
    );
  });

  it("reads the settle and snapshot mode the host changes per session from the config, on every call", () => {
    expect(bundleSource).toContain("const settleMs = tab2.context.config.timeouts?.settle ?? 500;");
    expect(bundleSource).toContain('this._includeSnapshot = this._context.config.snapshot?.mode ?? "full";');
    expect(bundleSource).toContain('const ariaFormat = this._includeSnapshot === "none" ? "none"');
    expect(bundleSource).toContain("settle: cliOptions.timeoutSettle");
    expect(bundleSource).toContain("options.timeoutSettle = numberParser(e.PLAYWRIGHT_MCP_TIMEOUT_SETTLE);");
  });

  it("lets the host replace a tab's wait after an action (action-wait.ts)", () => {
    // The method the adaptive wait replaces on each tab, with what it keeps of it.
    expect(bundleSource).toContain(
      "      async waitForCompletion(callback) {\n        await this._initializedPromise;\n        await waitForCompletion(this, callback);\n      }",
    );
    expect(bundleSource).toContain("      modalStates() {\n        return this._modalStates;");
    // Upstream's own wait, which stays the ceiling: settle, 5 s for requests, 10 s for load.
    const wait = bundleFunction("waitForCompletion");
    expect(wait).toContain("const settleMs = tab2.context.config.timeouts?.settle ?? 500;");
    expect(wait).toContain('await tab2.page.mainFrame().waitForLoadState("load", { timeout: 1e4 })');
    expect(wait).toContain("const timeout = new Promise((resolve) => setTimeout(resolve, 5e3));");
    // The DOM check runs in the utility world: the frame defaults to isolation.
    expect(bundleSource).toContain("async raceAgainstModalStates(action) {");
    expect(bundleSource).toMatch(
      /async evaluate\(pageFunction, arg2, options\) \{[^}]*this\._page[^}]*isolatedContext: options\?\.isolatedContext \?\? true/,
    );
  });

  it("numbers browser_network_request's index in the tab's own request list, and returns nothing for a part of a response that has not come, or for a body it cannot read (network-response.ts)", () => {
    expect(bundleSource).toContain("const request2 = await tab2.request(params2.index);");
    expect(bundleSource).toContain(
      "async request(index) {\n        await this._initializedPromise;\n        return this._requests.find((entry) => entry.index === index)?.request;",
    );
    expect(bundleSource).toContain("if (all)\n          return this._requests;");
    const part = bundleFunction("renderRequestPart");
    expect(part).toContain("const httpResponse = request2.existingResponse();\n  if (!httpResponse)\n    return;");
    // A body it cannot read is dropped without a word (`network-response.ts` unreadableBody).
    expect(part).toContain("try {\n      text2 = await httpResponse.text();\n    } catch {\n      return;\n    }");
    expect(bundleFunction("saveResponseBody")).toContain(
      "try {\n    body = await httpResponse.body();\n  } catch {\n    return void 0;\n  }",
    );
  });

  it("reports a failed action the way the click diagnosis reads it", () => {
    expect(bundleSource).toContain(
      "const text2 = json ? JSON.stringify({ isError: true, error: message }, null, 2) : `### Error\n${message}`;",
    );
    expect(bundleSource).toContain(
      "throw new Error(`Ref ${param.target} not found in the current page snapshot. Try capturing new snapshot.`);",
    );
    expect(bundleSource).toMatch(/getByRef\(ref\) \{\n\s+return this\.locator\(`aria-ref=\$\{ref\}`\);/);
  });

  it("keeps header routes in the chain and exposes their handlers to the pace", () => {
    expect(bundleSource).toContain("routes() {\n        return this._routes;");
    expect(bundleSource).toContain("await browserContext.route(entry.pattern, entry.handler);");
    expect(bundleSource).toContain("await route2.fallback({ headers });");
    expect(bundleSource).toContain("await response2.resolveClientFilename(params2.bodyFile)");
  });

  it("turns Chrome's HTTP cache off while a route intercepts, which is why the resource cache exists", () => {
    expect(bundleSource).toContain(
      'info.session.send("Network.setCacheDisabled", { cacheDisabled: this._page.needsRequestInterception() })',
    );
  });

  it("registers init scripts without installing a catch-all route", () => {
    expect(bundleSource).not.toContain("installInjectRoute");
    expect(bundleSource).not.toContain("routeInjecting");
    expect(bundleSource).toContain(
      'this._client.send("Page.addScriptToEvaluateOnNewDocument", {\n          source: initScript.source,',
    );
  });

  it("has no option with the name of a turno flag", () => {
    const help = execFileSync(process.execPath, [bin, "--help"], { env: sb.env, encoding: "utf8" });
    const upstreamPart = help.slice(help.indexOf("Every other flag is a Playwright MCP flag:"));
    for (const flag of Object.keys(TUNING_FLAGS)) expect(upstreamPart).not.toContain(`${flag} `);
  });

  it("has no upstream tool with the name of a turno tool", () => {
    expect(() => checkTurnoTools(TURNO_TOOLS, upstream().tools.browserTools)).not.toThrow();
  });

  it("still accepts the flags turno passes or documents", () => {
    const help = execFileSync(process.execPath, [bin, "--help"], { env: sb.env, encoding: "utf8" });
    for (const flag of [
      "--browser <browser>",
      "--user-data-dir <path>",
      "--config <path>",
      "--idle-timeout <timeout>",
      "--isolated",
      "--headless",
    ]) {
      expect(help).toContain(flag);
    }
  });

  describe("the pipe under the CDP connection, as cdp-mux.ts reaches it", () => {
    it("the in-process client reaches the server object behind any client object (toImpl)", () => {
      const start = bundleSource.indexOf("function createInProcessPlaywright()");
      const src = bundleSource.slice(start, bundleSource.indexOf("var playwright;", start));
      expect(src).toContain("clientConnection.toImpl = (x) => {");
      expect(src).toContain("return dispatcherConnection._dispatcherByGuid.get(x._guid)._object;");
    });

    it("the CDP connection keeps its transport in _transport and takes its reader and close handler once", () => {
      const src = bundleClass("CRConnection = class extends SdkObject {");
      expect(src).toContain("this._transport = transport;");
      expect(src).toContain("this._transport.onmessage = this._onMessage.bind(this);");
      expect(src).toContain("this._transport.onclose = this._onClose.bind(this);");
      // Its own ids count up from 1; Browser.close uses -9999. The multiplexer's are below -999999.
      expect(src).toContain("const id = ++this._lastId;");
      expect(bundleSource).toContain("kBrowserCloseMessageId = -9999;");
      // A message of a session it does not know is dropped, not an error.
      expect(src).toMatch(
        /const session = this\._sessions\.get\(message\.sessionId \|\| ""\);\s*if \(session\)\s*session\._onMessage\(message\);/,
      );
      // Only _onClose ever sets the reader again (to undefined).
      expect(src.match(/_transport\.onmessage =/g)?.length).toBe(2);
    });

    it("a session asserts on a reply it did not ask for: why the multiplexer takes its own replies first", () => {
      const src = bundleClass("CRSession = class _CRSession extends SdkObject {");
      expect(src).toContain("assert(!object.id, object?.error?.message || void 0);");
    });

    it("the browser ignores the attach of a browser target, and keeps the connection in _connection", () => {
      const src = bundleClass("CRBrowser = class _CRBrowser extends Browser {");
      expect(src).toContain("this._connection = connection;");
      expect(src).toMatch(
        /_onAttachedToTarget\(\{ targetInfo, sessionId, waitingForDebugger \}\) \{\s*if \(targetInfo\.type === "browser"\) return;/,
      );
      // A persistent launch auto attaches with waitForDebuggerOnStart on the root session.
      expect(src).toContain(
        'session.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })',
      );
    });

    it("the server context keeps its browser in _browser", () => {
      expect(bundleClass("BrowserContext = class _BrowserContext2 extends SdkObject {")).toContain(
        "this._browser = browser;",
      );
    });

    it("the pipe transport sends and reads parsed objects, one per NUL terminated frame", () => {
      const src = bundleClass("PipeTransport2 = class {");
      expect(src).toContain("this._pipeWrite.write(JSON.stringify(message));");
      expect(src).toContain("this.onmessage.call(null, JSON.parse(message));");
      expect(src).toContain("set onclose(onclose) {");
    });
  });
});
