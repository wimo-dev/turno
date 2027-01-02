import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { BrowserContext, CDPSession, Frame, Page } from "patchright-core";
import { FRAME_ANSWER_MS, boundSnapshots, frameName } from "./frame-answer.js";
import { type PressureLevel, type PressureProbe, memoryPressureProbe } from "turno-core/memory";
import type { SecretStore } from "turno-core/secrets";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { type ActFallback, type ActKey, actListed, resolveActFallback } from "./act-chain.js";
import type { Sampler } from "./act-model.js";
import { type SettleReport, installAdaptiveWait } from "./action-wait.js";
import { type FamilyDialogWait, installFamilyTitleRace } from "./tab-titles.js";
import {
  type OpenDialog,
  WITHHELD_DIALOG_MESSAGE,
  ScriptLimit,
  type ScriptPhase,
  UNWATCHED_TOOLS,
  callTimeoutMs,
  dialogRecheck,
  scriptTimeoutMs,
  stuckMessage,
  watchCall,
} from "./call-watchdog.js";
import { AttachTabs, type Download, downloadsNote } from "./attach-tabs.js";
import { captchaKeyOf, captchaSourceLabel, resolveCaptchaSource } from "./captcha.js";
import { refuseWhileBackground } from "./background-state.js";
import { heldLines, textOf } from "./batch.js";
import { coveredBeforeCall, resolveFailure } from "./diagnose.js";
import { allFramesOf, originOf, pageOpener, reachesOpener, targetInfo } from "./page-origin.js";
import {
  type Engine,
  type EngineFlags,
  type IdentityRef,
  type LaunchedBrowser,
  createEngine,
  engineChoice,
  readModeHumanizeNote,
} from "./engine.js";
import { WEBKIT_LIVE, WEBKIT_PANEL, webkitRefusal } from "./engine-webkit.js";
import type { LaunchKind } from "./exits.js";
import { TabGovernor, type TabView } from "./governor.js";
import {
  type HealthContext,
  type HealthRecord,
  NEEDS_AUTH_HOLD_MS,
  gateState,
  healthDue,
  needsAuthMessage,
  readHealth,
  runHealthCheck,
  writeHealth,
} from "./health.js";
import {
  AgentCursor,
  CursorInput,
  agentName,
  cursorTools,
  detach,
  doingOf,
  presenceCursorOptions,
  presenceDraws,
  resolveCursor,
} from "./agent-cursor.js";
import { BrowserDrawnCursor } from "./agent-cursor-cdp.js";
import {
  HumanInput,
  adaptiveSites,
  budgetWatched,
  callHumanizeLevel,
  currentCallLevel,
  humanizeTools,
  withHumanizeLevel,
} from "./human-input.js";
import { geolocationLaunchRefusal } from "./geolocation.js";
import { identityStateDir } from "./ids.js";
import { idleMs } from "./idle-timer.js";
import { browserSlot } from "./browser-slots.js";
import {
  DEFAULT_STEP_TIMEOUT_MS,
  HUMAN_STEP_TOOL,
  type StepParams,
  parseStepCall,
  runStep,
  stepBusyMessage,
  stepRunResult,
  stillWaiting,
  stillWaitingResult,
} from "./human-step.js";
import {
  DEFAULT_IDLE_MS,
  type LiveFlags,
  PAGE_INPUT_BY,
  describeChanges,
  formatPause,
  handBackWhenIdle,
  pausedWhileRunningNote,
  resolveLive,
  resumeNote,
  stillUsingMessage,
  timeoutMessage,
  viewRefusal,
} from "./live.js";
import { LiveServer } from "./live-server.js";
import { type HumanCue, actionKind } from "./live-effects.js";
import { Timeline } from "./live-timeline.js";
import { SidePanel } from "./side-panel.js";
import { appWindowCommand } from "./cli/app-window.js";
import { type LastClick, classifyClick, lastClickRefusal, unreadClickRefusal } from "./last-click.js";
import { Notifier, RunWatch, notifyOffByEnv } from "./notify.js";
import { openConfiguredRelayTurn, relaySetting } from "./relay.js";
import { MemoryWatch } from "./memory.js";
import { PACKAGE_VERSION, runtimeReport } from "./runtime-stats.js";
import { PageActivity } from "./page-activity.js";
import { pageScriptsOn } from "./page-script-tool.js";
import { consented } from "./consent.js";
import { names } from "./names.js";
import { withoutRefusedLaunchOptions } from "./launch-hygiene.js";
import { NETWORK_TOOLS, redactNetworkText } from "./network-redact.js";
import { CAPTURE_TOOL, type CaptureAccess, type SessionCapture, endCapture } from "./capture.js";
import { SAVE_TOOL, type SaveAccess } from "./save-page.js";
import { REWRITE_TOOL, type RewriteAccess, type RewriteHandler } from "./route-rewrite.js";
import { finishedRequests, missingResponse, unreadableBody } from "./network-response.js";
import {
  ARM_STEPS,
  type PasskeyNote,
  PasskeyArmTimeout,
  type PasskeyProbe,
  PasskeyWatch,
  createPasskeyProbe,
} from "./passkey.js";
import {
  type IdentityPolicy,
  blockedMessage,
  disabledTools,
  hostPatterns,
  policyEngineClash,
  policyRefusal,
  privateFileRefusal,
} from "./policy.js";
import { NavigationGuard } from "./policy-guard.js";
import { type PrivateNetwork, type PrivateNetworkOptions, startPrivateNetwork } from "./private-network.js";
import { PaceGate } from "./pace-gate.js";
import { PaceRoute, paceLines, tagSource, untag } from "./pace-route.js";
import { FlowRecorder, type PendingStep } from "./recorder.js";
import type { Flow } from "./flows.js";
import { fastActionsSetting } from "./fast-actions.js";
import { type VerificationStep, type VerifyExtraction, verifyFlowsEnabled, verifySavedFlow } from "./verify-flow.js";
import { DEFAULT_ACTION_TIMEOUT_MS, type Deadline, TargetReads, within } from "./target-read.js";
import { writesSettled } from "./write-queue.js";
import { DIALOG_NOTE, Recording, changesNothing, checkLiveTrace, engineMoves, tracesTmpDir } from "./recordings.js";
import { capOutputFolders } from "./output-cap.js";
import { onePassByEnv, Redactor, redactStream, SCRIPT_TOOLS, VaultGuard } from "./redact.js";
import { relayRejections } from "./rejection-relay.js";
import { AgentCode, type ScriptCall, codeUrlRefusal, ownBody, scriptOriginsFile } from "./agent-code.js";
import { UrlMask } from "./url-mask.js";
import { type ScriptGroup, ScriptStart, StorageGuard, type StorageSeen } from "./storage-guard.js";
import { StepReports } from "./step-reports.js";
import { type SystemProxy, systemProxy } from "./system-proxy.js";
import { type ExitProxy, checkExit } from "./exit-geo.js";
import { STORAGE_WRITE_TOOLS, maskStorageStateText } from "./storage-mask.js";
import type { ChallengeKind } from "./challenge-markers.js";
import {
  type ApiBlockEvent,
  type ChallengeEvent,
  type PageChallenge,
  needsPerson,
  recordApiBlock,
  watchApiBlocks,
  vaultAnswersCode,
  helperAnswersCode,
  recordChallenge,
  watchChallenges,
} from "./reputation.js";
import { installResources } from "./resources.js";
import { BandwidthMeter } from "./bandwidth.js";
import {
  type CodeWrite,
  type PageField,
  SENSITIVE_MARK,
  TYPING_TOOLS,
  maskSnapshots,
  secretValues,
  sensitiveFields,
  namesTarget,
  noPageRefusal,
  sensitiveRefusal,
  unreadFieldRefusal,
  typesIntoSensitive,
} from "./sensitive.js";
import {
  SESSION_CAPABILITY,
  SESSION_ENDED_METHOD,
  SESSION_META_KEY,
  clientFromMeta,
  sessionFromMeta,
} from "./session.js";
import { type SessionView, TabSharing, hasWindow, settledWithin, viewConfig } from "./sharing.js";
import { DEFAULT_TAB_LOCKS, DIRECT_SESSION, type TabLockPolicy } from "./tab-locks.js";
import { identityIdsWithSettings } from "./identities.js";
import { type HealthCheck, type IdentitySettings, namedExtensionFolders, readIdentitySettings } from "./settings.js";
import {
  DEFAULT_CAPS,
  type DefaultsContext,
  capsEngineClash,
  type EffectiveSettings,
  resolveDefaults,
  systemLocale,
} from "./defaults.js";
import { presentedOf } from "./effective.js";
import { readDetectedHealth } from "./health-detect.js";
import type { RecordPlan } from "./recordings.js";
import {
  type Providers,
  type StockAccess,
  TURNO_TOOLS,
  type TurnoTool,
  checkTurnoTools,
  ACT_TOOL_NAMES,
  optInTools,
  parseArguments,
} from "./tools.js";
import { DEFAULT_STEP_WAIT_MS, type OpenStep, StepTable, changeWaitsSetting } from "./step-wait.js";
import { type SnapshotForm, compactResultText, compactSnapshot, snapshotForm } from "./snapshot-compact.js";
import { SnapshotDeltas } from "./snapshot-delta.js";
import {
  CaptureHolds,
  STRICT_REFUSAL,
  coverCaptures,
  coveredLine,
  strictCapturesSetting,
  captureCoverSetting,
  takeCovered,
} from "./capture-mask.js";
import {
  NEAREST_HEADING,
  NEAREST_MS,
  missingTarget,
  nearestBlock,
  nearestOnPage,
  nearestSetting,
  SeenRefs,
  wantedOf,
} from "./nearest.js";
import { CallClock, type CallPhase, currentClock, resultTokens, timed, withClock, withLastText } from "./timing.js";
import { type Tuning, type TuningFlags, resolveTuning } from "./tuning.js";
import { type Palette, paletteOf } from "./presence.js";
import { type UiLocale, uiLocale, uiStrings } from "./ui-strings.js";
import { codeHelper } from "./code-helper.js";
import {
  VaultRedaction,
  type VaultSite,
  originAllowed,
  indexStamp,
  readCredential,
  vaultList,
  rpIdCovers,
  vaultHasSites,
  vaultHostsWithoutTotp,
  vaultTotpHosts,
} from "./vault.js";
import { VaultAuthenticators } from "./virtual-authenticator.js";
import { VaultClickWatches } from "./vault-click-watch.js";
import { allowedFor, passkeyUnavailable, recordedLoginMethod } from "./login-passkey.js";
import { NOT_SUBMITTED } from "./login-tool.js";
import {
  type BrowserBackendInstance,
  type ClientInfo,
  type IdleTimerLike,
  type McpConfig,
  type ServerBackend,
  type ServerBackendFactory,
  type ToolResult,
  type ToolSchemaJson,
  type UpstreamContext,
  type UpstreamTab,
  type UpstreamTool,
  type ZodObject,
  backendContext,
  toMcpTool,
  upstream,
} from "./upstream.js";
import { type BrowserWatch, PlainWatch } from "./watch.js";
import { BatchHints } from "./batch-hint.js";
import { pdfOptionTools, withoutRefusedRouteFields } from "./pdf-tool.js";
import { CLOSE_PREVIOUS_ATTACH, CLOSE_PREVIOUS_SHARED, clickFollowTools } from "./click-follow.js";
import { scopeWorkspaceFile, workspaceArgs, workspaceRefusal, workspaceRoot } from "./session-workspace.js";
import { checkWrite, guardedWrites, writeNoFollow } from "./workspace-files.js";
import { CpuMeter } from "./cpu-metrics.js";
import type { TurnoNote } from "./notes.js";

/**
 * turno-browser as the MCP server host.
 *
 * The command line is parsed by upstream's own option definitions (`decorateMCPCommand`), so
 * every Playwright MCP flag, its help text and its errors stay as they were; only the action
 * is turno's. The config is resolved by upstream (`resolveCLIConfigForMCP`: file, environment,
 * flags). Then, per MCP session, a `SessionBackend`:
 *
 * - lists the stock tools (upstream's `filteredTools`, rendered like upstream renders them),
 *   then the turno tools, then the tools a page registers through WebMCP;
 * - launches the browser on the first call that needs it, through the engine module, and
 *   wraps the context in upstream's `BrowserBackend`, which runs every stock tool;
 * - after the browser closes (idle limit, `browser_close`, a crash) launches it again on the
 *   next call, with the same profile;
 * - runs the tab governor on that browser and wraps each stock call with it: a parked
 *   tab loads again before a call uses it, and what the governor did since the last call is
 *   added to the result; a click or type that fails because of the element gets an error that
 *   says what is in the way (`diagnose.ts`);
 * - gives each browser its own copy of the config, so the identity's `settle` and a batch's
 *   snapshot-free steps change only that session;
 * - with `"sharing": "tabs"`, serves several agent sessions (mcpd's `_meta["io.turno/session"]`)
 *   in that one browser, each with its own backend, current tab and tab locks (`sharing.ts`);
 * - lists natural language actions when a model answers them, per connection (`act-chain.ts`:
 *   MCP sampling of that client, an API key in the environment, a subscription CLI on PATH, or
 *   the provider identity.json names), and captcha solving when a solver key is configured
 *   (`captcha.ts`), and hands those tools MCP sampling, routed to the calling session, when the
 *   client offers it;
 * - with the live view on (identity.json `live`, `--live`), holds every browser call while the
 *   user has paused the agent, and tells the held call what changed (`live.ts`, `live-server.ts`);
 *   a person step (`browser_request_human`, `human-step.ts`) holds them the same way, with the live
 *   view or without it (`watch.ts`);
 * - with a policy in identity.json (`policy.ts`), leaves its disabled tools out of the list and
 *   refuses them, checks every main-frame navigation against its allowed hosts
 *   (`policy-guard.ts`), and fails the call that met a blocked one;
 * - masks password and one-time code fields in every page snapshot and hides their values from
 *   every result, whoever typed them, refuses the agent's typing into them (`sensitive.ts`), drops
 *   credential values from network output (`network-redact.ts`), and says when a result ends on
 *   a challenge page (`reputation.ts`).
 *
 * stdio, the transport mcpd and every agent use, is served by turno with the MCP SDK.
 * `--port` keeps upstream's HTTP server (Host check, streamable HTTP and SSE) serving the
 * same session backends.
 */

/** The name and version the server reports in `initialize`. */
export const SERVER_INFO = { name: "turno-browser", version: PACKAGE_VERSION };

export interface HostOptions {
  compact?: boolean;
  config: McpConfig;
  cliOptions: Record<string, unknown>;
  /** Turno tools of this host (default: `TURNO_TOOLS`). */
  turnoTools?: readonly TurnoTool[];
  /** The engine for every launch, instead of the one the config selects (tests inject a fake). */
  engine?: Engine;
  /** The identity served (`--identity`): its runtime lock, settings, session health and reputation log. */
  identity?: IdentityRef;
  /** The `turno-browser-mcp` tab governor and throttling flags; they win over identity.json. */
  tuning?: TuningFlags;
  /** The secret store the vault reads (tests inject a fake); default: this machine's. */
  vaultStore?: SecretStore;
  /** With `"sharing": "tabs"`: how long a call waits for a held tab, and when an idle session lets go. */
  tabLocks?: Partial<TabLockPolicy>;
  /** `--engine` and `--attach`; they win over identity.json. */
  engineFlags?: EngineFlags;
  /** Stand-ins for the opt-in providers (tests inject fakes). */
  providers?: Providers;
  /** `--live` and `--live-wait`; they win over identity.json `live`. */
  live?: LiveFlags;
  /** Reads the memory pressure for `resources: "auto"` (tests inject one); default: turno-core's. */
  memory?: PressureProbe;
  /** How page snapshots leave the server; default: `TURNO_BROWSER_SNAPSHOT`, else delta. */
  snapshot?: SnapshotForm;
  /** `--nearest`: candidates under a "not found" error; default: `TURNO_BROWSER_NEAREST`, else off. */
  nearest?: boolean;
  /** `--change-waits`: person steps wait for changes; default: `TURNO_BROWSER_CHANGE_WAITS`, else off. */
  changeWaits?: boolean;
  /** `--strict-captures`: no capture of a tab a secret went into; default: `TURNO_BROWSER_STRICT_CAPTURES`, else off. */
  strictCaptures?: boolean;
  /** `--capture-cover`: whether screenshots cover secret fields; default: `TURNO_BROWSER_CAPTURE_COVER`, else on. */
  captureCover?: boolean;
  privateNetwork?: PrivateNetwork;
  fastActions?: boolean;
  relay?: boolean;
}

export interface Host {
  config: McpConfig;
  /**
   * Stock tools first, in upstream's order, then turno's. `sampling`: whether the connection's
   * client offers MCP sampling, which can be all natural language actions have to answer them.
   */
  listTools(client?: { sampling: boolean }): ToolSchemaJson[];
  factory: ServerBackendFactory;
  /** Hides vault values in a text this server is about to send. */
  redact(text: string): string;
  /** Releases the host's stderr redactor after its writers have finished. */
  close?(): void;
  /** The live view server, when the live view is on for the identity served. */
  live?: LiveServer;
  allowOwnPort?: PrivateNetwork["allowHostPort"];
  /** True while the identity's pace holds a request for the agent, until its slot at most (`pace-gate.ts`). */
  holding?(): boolean;
}

/** Tells the client a long call is still at work: MCP progress, when the call asked for it. */
type Progress = (elapsedMs: number, message: string) => void;

/** Why a script tool may not run, or why its result may not leave (`scriptRisk`). */
type ScriptRisk = "vault-code" | "unconfirmed" | "held" | "nearby" | "unreadable";

/**
 * The page a call decided on: the page a script tool was checked on, or the page a replay step
 * holds before it types a sensitive or secret-store value. The call acts there and nowhere else:
 * while it runs (`pinned.run`), upstream's tab tools take that page instead of the tab current by
 * then (`pinTabs`), and the call is refused, before it acts, once that page closed or showed
 * another document (`pinRefusal`).
 */
interface PagePin {
  page: Page;
  /** What acts there, for the refusal: a tool's name, or a replay step. */
  what: string;
  /** Since the check: "closed", or "showed another document". */
  moved?: string;
  /** Released once the call is over: work it started that outlives it is not pinned. */
  active: boolean;
  release(): void;
}

const pinned = new AsyncLocalStorage<PagePin>();

/** Pins `page` for `what`, from now on (`PagePin`). */
function pinPage(page: Page, what: string): PagePin {
  const main = page.mainFrame();
  const pin: PagePin = { page, what, active: true, release: () => {} };
  const navigated = (frame: Frame) => {
    if (frame === main) pin.moved ??= "showed another document";
  };
  const closed = () => {
    pin.moved = "closed";
  };
  page.on("framenavigated", navigated);
  page.once("close", closed);
  if (page.isClosed()) pin.moved = "closed";
  pin.release = () => {
    pin.active = false;
    page.off("framenavigated", navigated);
    page.off("close", closed);
  };
  return pin;
}

/** Why a pinned call does not act now: its page closed or showed another document since. */
function pinRefusal(pin: PagePin): string | undefined {
  if (!pin.moved) return undefined;
  return `${pin.what} did not go ahead: the page it was checked on ${pin.moved} before it could act there, and it acts on no other tab. Nothing was done; check the page and call it again.`;
}

/** Contexts whose tab lookups honor the pin of the call that runs (`pinTabs`). */
const pinnable = new WeakSet<UpstreamContext>();

/**
 * Upstream's tab tools take the tab they act on with `ensureTab` as they start, and the result's
 * snapshot reads `currentTabOrDie`: in a pinned call both give the pinned page's tab, and
 * `ensureTab` throws when that page closed or showed another document since the check, so the
 * call fails without acting. Outside a pinned call they are upstream's own.
 */
function pinTabs(ctx: UpstreamContext | undefined): void {
  if (!ctx || pinnable.has(ctx)) return;
  pinnable.add(ctx);
  const own = ctx as unknown as { ensureTab(): Promise<UpstreamTab>; currentTabOrDie(): UpstreamTab };
  const ensureTab = own.ensureTab.bind(ctx);
  const currentTabOrDie = own.currentTabOrDie.bind(ctx);
  const tabOf = (pin: PagePin) => ctx.tabs().find((tab) => tab.page === pin.page);
  own.ensureTab = async () => {
    const pin = pinned.getStore();
    if (!pin?.active) return await ensureTab();
    await ctx.ensureBrowserContext();
    const tab = tabOf(pin);
    if (!tab) pin.moved = "closed";
    const why = pinRefusal(pin);
    if (why || !tab) throw new Error(why);
    return tab;
  };
  own.currentTabOrDie = () => {
    const pin = pinned.getStore();
    return (pin?.active ? tabOf(pin) : undefined) ?? currentTabOrDie();
  };
}

/** Runs `act` pinned to `pin`'s page, on the tabs of `backend`. */
function onPinned<T>(pin: PagePin | undefined, backend: BrowserBackendInstance, act: () => Promise<T>): Promise<T> {
  if (!pin) return act();
  pinTabs(backendContext(backend));
  return pinned.run(pin, act);
}

/** The pin of the call that runs, while it is active. */
function activePin(): PagePin | undefined {
  const pin = pinned.getStore();
  return pin?.active ? pin : undefined;
}

/**
 * The script calls of the tool call that runs: the call watchdog marks them answered when it
 * answers that call, so a tab the agent moves to afterwards is not counted as theirs.
 */
const answeredCalls = new AsyncLocalStorage<Set<ScriptCall>>();

/** The pending part of a call held by the read of the page's fields before it. */
const FIELDS_BEFORE = "the read of the page's fields before the call";
const SHOTS_BEFORE = "the screenshot of the last step";

/**
 * The tool call that runs: a script tool's limit (`ScriptLimit`), told when its script starts and
 * ends, and the part of the call it is in, for the watchdog's answer. One per call, so a call the
 * watchdog answered, still running, does not write over the next call's part.
 */
const calls = new AsyncLocalStorage<CallState>();

/**
 * One tool call as it runs (`calls`). `answered` and `cancelled` are its mark: once the watchdog
 * answered it, or the client cancelled it, no stock action of it starts (`stockAction`).
 * `actionBegan` says one did, which the watchdog's answer tells the agent.
 */
interface CallState {
  started: number;
  tool?: string;
  limit?: ScriptLimit;
  part?: string;
  dialogCutoff?: ReturnType<typeof dialogRecheck>;
  answered?: boolean;
  cancelled?: boolean;
  actionBegan?: boolean;
  /** The call began with no page to act on (no browser, or no tab of its session): from then (`Date.now()`) it opens. */
  opensFrom?: number;
  /** When the call had the page its action uses (`pageReady`). */
  pageAt?: number;
  /** Each launch the call waited for, including retries. */
  launches?: Set<LaunchWait>;
  expired?: () => boolean;
}

/** A launch's wait for a slot under TURNO_BROWSER_MAX_BROWSERS (`Date.now()`). */
interface LaunchWait {
  from?: number;
  to?: number;
}

/** The watchdog's answer for a call still starting the browser or opening its tab. */
const OPENING_PART = "the start of the browser and the call's tab";

/**
 * The call has the page its action uses: its limit counts in full from now (`watchCall`'s
 * `opening`). Each path calls it once it has that page, before the checks and the action. A path
 * that does not leaves the call counted from its start plus OPENING_UNCOUNTED_MS: the miss costs
 * 30 s at most, never a wait without end.
 */
function pageReady(): void {
  const call = calls.getStore();
  if (call?.opensFrom !== undefined) call.pageAt ??= Date.now();
}

/** Each distinct launch the call waits for (`LaunchWait`). */
function waitsFor(launch: LaunchWait): void {
  const call = calls.getStore();
  if (call?.opensFrom === undefined) return;
  call.launches ??= new Set();
  call.launches.add(launch);
}

/** The part of `[a, b]` inside `[c, d]`, in ms. */
const overlap = (a: number, b: number, c: number, d: number) => Math.max(0, Math.min(b, d) - Math.max(a, c));

/**
 * Set around the backend call of a stock tool that acts (`callStock`, `callShared`): the
 * backend's wrapper checks the call's mark right before upstream runs it, with nothing awaited in
 * between. turno's own backend calls (a snapshot after the action, the one after a pause) are not
 * marked, and run whatever the mark says.
 */
const stockAction = new AsyncLocalStorage<true>();

/** Why a call's action does not start: the call was answered or cancelled before it (`CallState`). */
function ended(call: CallState | undefined): string | undefined {
  if (call?.cancelled) return "the client cancelled the call";
  if (call?.answered || call?.expired?.()) return "this server already answered the call";
  return undefined;
}

/** What a step or an action that does not start because its call ended says. */
function endedRefusal(name: string, why: string): string {
  return `${name} was not run: ${why} before its action started. Nothing was done; you may call it again.`;
}

/**
 * The calls that only read, by name, and by their action where a tool both reads and acts: they
 * may still run once their call ended. Any other call acts, a new tool included (`startsAction`).
 */
const ONLY_READS = new Map<string, (args: Record<string, unknown>) => boolean>([
  ["browser_snapshot", () => true],
  ["browser_console_messages", () => true],
  ["browser_network_requests", () => true],
  ["browser_tabs", (args) => args.action === "list"],
  ["browser_record", (args) => args.action === "status"],
]);

/** Whether a call acts on the browser or writes anything (`ONLY_READS`). */
function startsAction(name: string, args: Record<string, unknown>): boolean {
  return !ONLY_READS.get(name)?.(args);
}

/**
 * The call's mark, checked right before an effect of a call that acts, with nothing awaited between
 * the check and the effect: the refusal when the call ended. With `begins`, the effect is the
 * action itself, and the call is marked as begun (`actionBegan`).
 */
function refuseEnded(name: string, args: Record<string, unknown>, begins: boolean): string | undefined {
  const call = startsAction(name, args) ? calls.getStore() : undefined;
  const why = ended(call);
  if (why) return endedRefusal(name, why);
  if (call && begins) call.actionBegan = true;
  return undefined;
}

/**
 * A stock call that is the tool call itself (not a step of a batch, a flow or an act run): the
 * page `afterCall` reads the fields of after it, so the backend's hook reads them beside the
 * storage read instead of after it (`fieldsAfterCall`).
 */
const fieldsAfter = new AsyncLocalStorage<() => Page | undefined>();

/** A tool call's script tool, once let run (`refuseScript`): the page it runs on, and its call. */
interface ScriptScope {
  pin?: PagePin;
  calls: ScriptCall[];
}

/** Upstream joins the text parts of a result into one (`mergeTextParts`). */
export function mergeTextParts(result: ToolResult): ToolResult {
  const content: ToolResult["content"] = [];
  const texts: string[] = [];
  for (const part of result.content) {
    if (part.type === "text") {
      texts.push((part as { text: string }).text);
      continue;
    }
    if (texts.length) {
      content.push({ type: "text", text: texts.join("\n") });
      texts.length = 0;
    }
    content.push(part);
  }
  if (texts.length) content.push({ type: "text", text: texts.join("\n") });
  return { ...result, content };
}

/**
 * Adds what the tab governor did to a stock tool's result: parked tabs are marked in a tab list,
 * and closed or parked tabs are listed in a last section (under `turno.tabs` in JSON). With the
 * low-resource preset, a note when memory runs low follows (under `turno.memory`).
 */
function withGovernor(
  result: ToolResult,
  governor: TabGovernor,
  json: boolean,
  owner?: string,
  view?: TabView,
  memory?: string,
): ToolResult {
  const notes = governor.takeNotes(owner);
  const first = result.content[0];
  if (!first || first.type !== "text") return result;
  let text = governor.annotateTabs((first as { text: string }).text, view);
  if (notes.length || memory) {
    if (json) {
      try {
        const payload = JSON.parse(text) as Record<string, unknown>;
        const turno = { ...(notes.length ? { tabs: notes } : {}), ...(memory ? { memory } : {}) };
        text = JSON.stringify({ ...payload, turno }, null, 2);
      } catch {
        /* not JSON after all: leave it */
      }
    } else {
      if (notes.length) text += `\n### Tab governor\n${notes.map((n) => `- ${n}`).join("\n")}`;
      if (memory) text += `\n### Memory\n- ${memory}`;
    }
  }
  return { ...result, content: [{ ...first, text }, ...result.content.slice(1)] };
}

/** What a step of a batch, a replay or an act run meets once the user pauses the agent. */
const PAUSED_STEP = "The user paused the browser";

/** A held call's result with the resume note first (under `turno.live` in JSON). */
function withNote(result: ToolResult, note: string, json: boolean, key = "live", value: unknown = note): ToolResult {
  const first = result.content[0];
  if (!first || first.type !== "text") return { ...result, content: [{ type: "text", text: note }, ...result.content] };
  const text = (first as { text: string }).text;
  if (json) {
    try {
      const payload = JSON.parse(text) as Record<string, unknown>;
      const turno = (payload.turno ?? {}) as Record<string, unknown>;
      const out = JSON.stringify({ ...payload, turno: { ...turno, [key]: value } }, null, 2);
      return { ...result, content: [{ ...first, text: out }, ...result.content.slice(1)] };
    } catch {
      /* not JSON after all: put the note first */
    }
  }
  return { ...result, content: [{ ...first, text: `${note}\n\n${text}` }, ...result.content.slice(1)] };
}

function errorResultOf(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function errorResult(message: string, json: boolean): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: json ? JSON.stringify({ isError: true, error: message }, null, 2) : `### Error\n${message}`,
      },
    ],
    isError: true,
  };
}

/** How long a one-time code read from a page stays redacted, as a vault one-time code. */
const FIELD_CODE_MS = 10 * 60_000;
/** Longest a result waits for the challenge check of the page it ended on. */
const CHALLENGE_WAIT_MS = 2_000;

/** One line per wait after an action: its time and how it ended. */
function waitNote(reports: readonly SettleReport[]): string {
  return reports
    .map((r) => `${r.ms} ms, ${r.outcome}${r.cause ? ` (${r.cause})` : ""}, ${r.requests} requests`)
    .join("\n");
}

/** A result of browser_route_list or browser_unroute with what the rewrite rules add to its Result (`key` in JSON). */
function withRewrites(result: ToolResult, json: boolean, key: string, value: unknown, added: string): ToolResult {
  const [first, ...rest] = result.content;
  if (first?.type !== "text") return result;
  const text = (first as { text: string }).text;
  if (json) {
    try {
      const out = JSON.stringify({ ...(JSON.parse(text) as object), [key]: value }, null, 2);
      return { ...result, content: [{ ...first, text: out }, ...rest] };
    } catch {
      /* not JSON after all: the text form */
    }
  }
  const shown = text.replace(/^No active routes$/m, "No active routes of browser_route");
  const at = shown.indexOf("\n### ", shown.indexOf("### Result") + 1);
  const end = at < 0 ? shown.length : at;
  return { ...result, content: [{ ...first, text: `${shown.slice(0, end)}\n${added}${shown.slice(end)}` }, ...rest] };
}

/** A note after the rest of a result (under `turno.<key>` in JSON). */
function withTrailer(result: ToolResult, title: TurnoNote, note: string, key: string, json: boolean): ToolResult {
  const first = result.content[0];
  if (!first || first.type !== "text")
    return { ...result, content: [...result.content, { type: "text", text: `### ${title}\n${note}` }] };
  const text = (first as { text: string }).text;
  if (json) {
    try {
      const payload = JSON.parse(text) as Record<string, unknown>;
      const turno = (payload.turno ?? {}) as Record<string, unknown>;
      const out = JSON.stringify({ ...payload, turno: { ...turno, [key]: note } }, null, 2);
      return { ...result, content: [{ ...first, text: out }, ...result.content.slice(1)] };
    } catch {
      /* not JSON after all: add a section */
    }
  }
  return { ...result, content: [{ ...first, text: `${text}\n### ${title}\n${note}` }, ...result.content.slice(1)] };
}

/** The notification's words for each kind of challenge page. */
const CHALLENGE_SHOWS: Record<ChallengeKind, string> = {
  captcha: "shows a captcha",
  verify: "shows a check for a person",
  code: "asks for a one-time code",
  block: "blocks this browser",
  locked: "says the account is locked",
  "signed-out": "says the session ended",
  unavailable: "says the site is unavailable",
};

/**
 * The one-time code helper as the host sees it: set and usable, unset, or set with a value that
 * cannot be used (`problem`, the reason). Such a helper answers no code page; the agent, the
 * person and the server's stderr are told instead.
 */
function codeHelperState(env: NodeJS.ProcessEnv): { set: boolean; problem?: string } {
  try {
    return { set: codeHelper(env) !== undefined };
  } catch (err) {
    return { set: false, problem: (err as Error).message };
  }
}

/** What the agent and the person read about a one-time code helper that cannot be used. */
function helperProblemNote(problem: string): string {
  return `The one-time code helper is set but cannot be used (${problem}), so browser_login cannot ask it: the person should run turno-browser doctor.`;
}

/**
 * What the agent reads when the page it ended on is a challenge (`reputation.ts`), and which way
 * it goes: a captcha widget to the configured solver (`solver` says where its key came from),
 * anything else, or any captcha without a solver key, to a person.
 */
function challengeNote(
  event: PageChallenge,
  solver: string | undefined,
  codeBy?: "vault" | "helper",
  helperProblem?: string,
  captchaClick = false,
): string {
  if (event.kind === "code") {
    const from = event.markers.filter((m) => m.startsWith("channel: ")).map((m) => m.slice("channel: ".length));
    const sent = from.length ? ` (${from.join(" or ")})` : "";
    if (codeBy === "helper")
      return `This page (${event.site}) asks for a one-time code${sent}. The person set a one-time code helper and the vault keeps this site's sign-in: call browser_login, which asks the helper for the code and waits for it. If it fails or finds none, ask the person, and never type a guessed code, which can lock the account.`;
    if (codeBy === "vault")
      return `This page (${event.site}) asks for a one-time code${sent}. The vault keeps this site's one-time code secret: call browser_login, which types the current code.`;
    const unusable = helperProblem ? ` ${helperProblemNote(helperProblem)}` : "";
    return `This page (${event.site}) asks for a one-time code${sent}. Only the account's owner has it: ask the person for it (with browser_request_human, if this server offers it), and never type a guessed code, which can lock the account.${unusable}`;
  }
  if (event.kind === "signed-out")
    return `This page (${event.site}) says the session ended. Sign in again with browser_login if the vault has this site; otherwise ask the person (with browser_request_human, if this server offers it).`;
  if (event.kind === "unavailable")
    return `This page (${event.site}) says the site cannot serve it right now (its server is down, a gateway timed out, or maintenance). Nothing on it needs an answer and it does not refuse this browser, so another browser or address does not help: try again later.`;
  if (event.kind === "locked")
    return `This page (${event.site}) says the account is locked or suspended. Do not try to sign in again: more tries can keep it locked. Tell the person (with browser_request_human, if this server offers it) and stop work on this site.`;
  const what =
    event.kind === "captcha"
      ? "a captcha"
      : event.kind === "verify"
        ? "a check that asks whether a person is there"
        : "a page that blocks this browser (or limits how often it may ask)";
  if (event.kind === "captcha" && captchaClick)
    return `This page (${event.site}) shows ${what}. Call browser_solve_captcha: under the identity's consent it clicks the checkbox itself${solver ? `, and the configured solver (${solver}) answers what a click cannot` : ""}. If it reports image puzzles or no token, ask the person with browser_request_human.`;
  if (event.kind === "captcha" && solver)
    return `This page (${event.site}) shows ${what}. A captcha solver is configured (${solver}): call browser_solve_captcha, then submit the form; if it finds no widget it can answer, ask the person with browser_request_human.`;
  const who = event.kind === "captcha" ? "No captcha solver key is configured, so a person" : "A person";
  return `This page (${event.site}) shows ${what}. ${who} should handle it: ask them to (with browser_request_human, if this server offers it), and go on once they are done.`;
}

/** What the agent reads when a fetch or XHR of the page's own site was refused (`watchApiBlocks`). */
function apiBlockNote(e: Omit<ApiBlockEvent, "ts">): string {
  const at = `${e.host}${e.path}`;
  if (e.vendor)
    return `A request of this page to ${at} got ${e.status} from ${e.vendor}'s block. Stop work on this site: tell the person (with browser_request_human, if this server offers it), and do not retry now.`;
  return `A request of this page to ${at} was refused with ${e.status}: possibly a block, or an ended session. Compare with a request that worked on this site before treating it as a block; if the site does block this browser or limits how often it may ask, stop work on this site and tell the person (with browser_request_human, if this server offers it).`;
}

/** The host of an address, or the address when it has none. */
function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/**
 * A call's arguments with the URL credentials the agent was shown masked put back, in every
 * `url` argument at any depth (a navigation, a new tab, a batch step): the agent can open a link
 * it read without ever reading its token (`url-mask.ts`).
 */
function withUrlsRestored<T>(value: T, redactor: Redactor): T {
  return mapUrls(value, (url) => redactor.restoreUrl(url));
}

/**
 * The same arguments with their URL credentials masked again: what a recorded flow keeps on disk.
 * A path segment masked only by its shape is saved as it is, so a later server can replay it.
 */
function withUrlsMasked<T>(value: T, redactor: Redactor): T {
  return mapUrls(value, (url) => redactor.flowText(url));
}

/** `value` with `fn` applied to every string under a `url` key, at any depth. */
function mapUrls<T>(value: T, fn: (url: string) => string): T {
  if (Array.isArray(value)) return value.map((v) => mapUrls(v, fn)) as T;
  if (!value || typeof value !== "object") return value;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const next = k === "url" && typeof v === "string" ? fn(v) : mapUrls(v, fn);
    if (next !== v) changed = true;
    out[k] = next;
  }
  return changed ? (out as T) : value;
}

/** A result's text parts with credentials replaced (`network-redact.ts`). */
function redactNetworkResult(result: ToolResult): ToolResult {
  return {
    ...result,
    content: result.content.map((part) =>
      part.type === "text" ? { ...part, text: redactNetworkText((part as { text: string }).text) } : part,
    ),
  };
}

/**
 * How long a session's call waits for that session's end before it goes on without it. The end
 * gives each tab a dialog holds 1 s, all at once, and waits up to 2 s for other sessions' calls
 * before it closes tabs: a wait this long means the end is stuck.
 */
export const SESSION_END_WAIT_MS = 10_000;

/**
 * The ends of client sessions still under way. A call of the session waits for its end, up to
 * `waitMs` or until the call is cancelled, and then goes on as if no end were running. A wait that
 * ran out marks the end overtaken: the end then leaves the session's tabs to the call, and the
 * session's later calls no longer wait for it.
 */
export class SessionEnds {
  private readonly ending = new Map<string, Promise<void>>();
  private readonly overtaken = new WeakSet<Promise<void>>();

  constructor(private readonly waitMs = SESSION_END_WAIT_MS) {}

  /** Runs `end` as the end of `session`; `end` asks `overtaken` whether a call stopped waiting for it. */
  async run(session: string, end: (overtaken: () => boolean) => Promise<void>): Promise<void> {
    let ended: Promise<void> | undefined;
    ended = end(() => ended !== undefined && this.overtaken.has(ended));
    this.ending.set(session, ended);
    try {
      await ended;
    } finally {
      if (this.ending.get(session) === ended) this.ending.delete(session);
    }
  }

  /** Resolves once the end of `session` under way settles, `waitMs` passes or `signal` aborts. */
  async settled(session: string | undefined, signal?: AbortSignal): Promise<void> {
    const ended = session === undefined ? undefined : this.ending.get(session);
    if (!ended || this.overtaken.has(ended) || signal?.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort = () => {};
    // A failed end is its caller's error, not the call's. A cancelled call goes on without taking
    // the tabs from the end: it is about to answer.
    const ranOut = await Promise.race([
      ended.then(
        () => false,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), this.waitMs);
        abort = () => resolve(false);
        signal?.addEventListener("abort", abort, { once: true });
      }),
    ]);
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (ranOut) this.overtaken.add(ended);
  }
}

/**
 * One MCP session. Implements upstream's server backend contract, so upstream's HTTP server
 * can serve it as well as turno's stdio server.
 */
/** A session's running browser, as the host drives it. */
/**
 * The idle limit as a session sees it: it counts from the end of the last tool call and never
 * while one runs. Upstream's `BrowserBackend` pokes the timer at the start of a call only, so a
 * call that took longer than the limit (a slow page, a busy machine, a short `TURNO_BROWSER_IDLE`)
 * had Chrome closed under it and failed with "Target page, context or browser has been closed".
 */
export class CallIdleTimer implements IdleTimerLike {
  private calls = 0;
  constructor(
    private readonly inner: IdleTimerLike,
    /** False once the browser closed: counting again would only close it a second time. */
    private readonly open: () => boolean,
  ) {}

  /** Upstream's poke at the start of a call: ignored while a call holds the timer. */
  poke(): void {
    if (this.calls === 0 && this.open()) this.inner.poke();
  }

  /** Stops the countdown until the returned function runs (once) at the end of the call. */
  begin(): () => void {
    this.calls++;
    this.inner.dispose();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.calls--;
      this.poke();
    };
  }

  dispose(): void {
    this.inner.dispose();
  }
}

/** One tab of the open browser, for `tabs <id>` (`SessionBackend.tabRows`). */
export interface TabRow {
  /** Its number in `browser_tabs`. */
  index: number;
  /** A parked tab's own address, not about:blank. */
  url: string;
  title: string;
  parked: boolean;
  /** With `"sharing": "tabs"`: the session that holds it, else the last one that worked in it. */
  session: string | null;
  held: boolean;
  /** How long ago a session last took it; null when none did. */
  idleMs: number | null;
}

/** `page.title()`, or "" when it does not come within `ms`. */
async function titleWithin(page: Page, ms: number): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(""), ms);
  });
  try {
    return await Promise.race([page.title().catch(() => ""), late]);
  } finally {
    clearTimeout(timer);
  }
}

interface Running {
  backend: BrowserBackendInstance;
  /** The config this browser's `BrowserBackend` reads on every call (a copy per launch). */
  config: McpConfig;
  launched: LaunchedBrowser;
  governor: TabGovernor;
  tuning: Tuning;
  /** The identity's palette (`presence.ts`), shared by every agent session on it. */
  palette?: Palette;
  /** Attach mode: the file chooser, console log and downloads of each tab (`attach-tabs.ts`). */
  attachTabs?: AttachTabs;
  /** With the low-resource preset: the note for tool results when memory runs low. */
  memory?: MemoryWatch;
  /** The idle limit, held by every call in flight. */
  idle?: CallIdleTimer;
  /** `"sharing": "tabs"`: each session's backend and its tab locks. */
  sharing?: TabSharing;
  /** Traces and screenshots of this browser, when identity.json `record` asks for them. */
  recording?: Recording;
  /** Human-like input, when humanize is on: also types a `browser_login` fill. */
  input?: HumanInput;
  /** The agent cursor, when someone can see the browser (`agent-cursor.ts`). */
  cursor?: AgentCursor;
  /** The language of what the person sees in this browser: the identity's (`ui-strings.ts`). */
  locale: UiLocale;
  /** The policy's domain check, when it has allowedDomains (`policy-guard.ts`). */
  guard?: NavigationGuard;
  /** The identity's pace on this browser's requests (`pace-route.ts`). */
  pace?: PaceRoute;
  /** The passkey prompts of this browser's pages (`passkey.ts`). */
  passkeys?: PasskeyWatch;
  /** Wraps a page's credential methods while the agent acts on it (`passkey.ts`). */
  passkeyProbe?: PasskeyProbe;
  /** Chrome's virtual authenticator for the vault's passkeys (`virtual-authenticator.ts`), on Chrome only. */
  authenticators?: VaultAuthenticators;
  /** Each active recording kind and the sessions recording it. Outside shared tabs all calls use one backend. */
  devtools: Map<string, Set<string>>;
  traceDir: string;
  /** The devtools recordings a start call checked and has not finished, with how many such calls (`refuseStartWhileHeld`). */
  devtoolsStarting: Map<string, number>;
  /** Opposite recording calls must not overtake each other, even during the guard checks. */
  pendingDevtools: Set<{ name: string; session: string; call: CallState | undefined }>;
  /** The person's own input in this Chrome's window, when it has one (`page-activity.ts`). */
  activity?: PageActivity;
  /** A click that buys, sends, publishes or deletes is the person's (`last-click.ts`). */
  lastClick: boolean;
}

/** Input the agent's own action can still cause after its call ends (a focus moving, a scroll easing out). */
const ACTIVITY_GRACE_MS = 400;
/** How long the read after a script asks the browser again about a page's target it did not tell. */
const UNTOLD_ASK_MS = 1_500;

/** How a call went through the pause gate, for the live view's timeline. */
interface GateTrace {
  held?: { ran: boolean };
}

/** The part of a call its passkey watch is, before the action (`armPasskeys`), for the watchdog's answer. */
const PASSKEY_WATCH = "the passkey watch turno sets on the page, before the call";

/** Calls that act on no page's content, or leave it: the passkey probe stays out of them. */
const NO_PASSKEY_ARM: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_navigate_back",
  "browser_tabs",
  "browser_close",
  "browser_resize",
  "browser_wait_for",
]);

/** The devtools capability's tools that start and stop a recording, and what each records. */
const DEVTOOLS_START: ReadonlyMap<string, string> = new Map([
  ["browser_start_tracing", "a trace"],
  ["browser_start_video", "a video"],
  ["browser_start_recording", "an action recording"],
]);
/**
 * A devtools recording asked for while the vault's authenticator is on (a passkey sign-in or
 * registration): refused, since a trace keeps the DevTools calls that carry the key.
 */
export function refuseDuringCeremony(running: Pick<Running, "authenticators">, name: string): string | undefined {
  const what = DEVTOOLS_START.get(name);
  if (!what || !running.authenticators?.active) return undefined;
  return `${name} cannot start while the vault's passkey authenticator is on a tab (a passkey sign-in or registration): start ${what} once it returns`;
}

/**
 * A devtools recording asked for while the vault guard holds a page (filled by browser_login or
 * a flow, or typed into by the person in a step) or a person step holds the browser: refused
 * until the page has moved on to another document and the step has ended.
 */
export function refuseWhileHeld(
  name: string,
  guard: Pick<VaultGuard, "holdsAny">,
  stepHolds: () => boolean,
): string | undefined {
  const what = DEVTOOLS_START.get(name);
  if (!what) return undefined;
  if (guard.holdsAny())
    return `${name} cannot start while a page holds values browser_login filled (or the person typed in a step): start ${what} before browser_login, or once that page has moved on to another document`;
  if (stepHolds())
    return `${name} cannot start while a person step (${HUMAN_STEP_TOOL}) is open: start ${what} once it has ended`;
  return undefined;
}

/** The devtools recording the agent runs in this browser now, or one a start call checked and has not finished. */
export function devtoolsNow(running: Pick<Running, "devtools" | "devtoolsStarting">): string | undefined {
  return [...running.devtools.keys()][0] ?? [...running.devtoolsStarting.keys()][0];
}

function releaseRecording(running: Running, kind: string, owner: string): void {
  const owners = running.devtools.get(kind);
  if (owners?.delete(owner) && !owners.size) {
    running.devtools.delete(kind);
    running.recording?.devtoolsDone(kind);
  }
}

/** A person step asked for while the agent records with the devtools capability (`devtoolsNow`): refused. */
export function refuseStepWhileRecording(devtools: string | undefined): string | undefined {
  if (!devtools) return undefined;
  const stop = [...DEVTOOLS_START].find(([, what]) => what === devtools)?.[0].replace("_start_", "_stop_");
  return `${HUMAN_STEP_TOOL} starts no step while you record ${devtools} with the devtools capability: stop it first${stop ? ` (${stop})` : ""}`;
}

/** A start call that passed its checks (`refuseStartWhileHeld`) ended: it no longer counts as starting. */
function devtoolsStartEnded(running: Pick<Running, "devtoolsStarting">, what: string): void {
  const left = (running.devtoolsStarting.get(what) ?? 0) - 1;
  if (left > 0) running.devtoolsStarting.set(what, left);
  else running.devtoolsStarting.delete(what);
}

const DEVTOOLS_STOP: ReadonlyMap<string, string> = new Map([
  ["browser_stop_tracing", "a trace"],
  ["browser_stop_video", "a video"],
  ["browser_stop_recording", "an action recording"],
]);

/** What held a call as the watchdog answered it, read at once (`stuck`). */
type Held = { part?: string; step?: CallPhase; limitMs: number; script?: ScriptPhase };

class SessionBackend extends EventEmitter implements ServerBackend {
  private clientInfo: ClientInfo | undefined;
  /** The steps of this server's sessions when there is no live view: they say when one looks stuck. */
  private ownSteps: Timeline | undefined;
  /** The presence level of the running browser draws in the page (`presenceDraws`): it shows a stuck session. */
  private showsStuck = false;
  /**
   * The same levels show the notch in place of the badge (`AgentCursorOptions.notch`): only then
   * does the server tell the cursor what each call does, a sign-in, a flow being recorded and the
   * person's step. At off (the default) none of it runs.
   */
  private showsNotch = false;
  private current: Promise<Running> | undefined;
  /** The backend of the running browser, for the WebMCP tools a page registers. */
  private live: BrowserBackendInstance | undefined;
  private launched: LaunchedBrowser | undefined;
  /** The launch `current` runs, and the tabs of the running browser, for the call that begins. */
  private launchWait: LaunchWait = {};
  private sharing: TabSharing | undefined;
  private disposed = false;
  /** What the last launch records, identity.json `record` and its defaults together. */
  private recordSettings: { flows: boolean } | undefined;
  /** What the exit check found wrong, told once in the next result (`exit-geo.ts`). */
  private exitNote: string | undefined;
  /** The sessions whose calls that act run now (the last to start last): a navigation then is the agent's. */
  private readonly callers: string[] = [];
  /** That read mode runs with humanize off, told once per server in the next result. */
  private readModeNote: string | undefined;
  private readModeNoted = false;
  /** Child frames found silent per page, until the next result of a call on that page. */
  private readonly silentFrames = new Map<Page, Set<string>>();
  /** Each client session's flow recorder: a recording belongs to the session that started it. */
  private readonly recorders = new Map<string, FlowRecorder>();
  /** The ends of client sessions still under way (`endSession`), which that session's next call waits for. */
  private readonly ends = new SessionEnds();
  /** Each session's request capture (`capture.ts`), raw until read. */
  private readonly captures = new Map<string, SessionCapture>();
  /** The request rules of browser_route_rewrite: by session, then by pattern. */
  private readonly rewrites = new Map<string, Map<string, RewriteHandler>>();
  /** The agent name each client session's calls came with (mcpd, a shared host), for the cursor. */
  private readonly clients = new Map<string, string>();
  /** Attach mode: the user's tabs the agent chose with `browser_tabs` select, the only ones it may work in. */
  private readonly chosenUserTabs = new WeakSet<Page>();
  /**
   * Attach mode: the person's tab a result last said the agent has not selected, so a tab list
   * after it does not say it again. Cleared once a tab the agent works in is current again.
   */
  private notedUserTab: Page | undefined;
  /** The once-per-session hint toward browser_batch for pages opened one call each. */
  private readonly batchHints = new BatchHints();
  /** The last whole snapshot each client session was given, for the deltas after its actions. */
  private readonly deltas = new SnapshotDeltas();
  /** The refs each session was shown, for the candidates under a not-found error (`nearest.ts`). */
  private readonly seenRefs = new SeenRefs();
  /** When the sensitive fields of a page were last read (a snapshot reads them too). */
  private readonly fieldsRead = new WeakMap<Page, number>();
  /** The dialogs each page shows, oldest first, for the call watchdog's answer (`call-watchdog.ts`). */
  private readonly openDialogs = new WeakMap<Page, OpenDialog[]>();
  /** Pages that show a dialog now, for a call to find one in its tab's family. */
  private readonly dialogPages = new Set<Page>();
  /** Each popup's opener, once known (`page.opener()`). */
  private readonly openerOf = new WeakMap<Page, Page>();
  /** Resolves once a page's opener is in `openerOf` and its target in `targets`. */
  private readonly openerKnown = new WeakMap<Page, Promise<void>>();
  /** Each page's Chrome target id (`Target.getTargetInfo`). */
  private readonly targetOf = new WeakMap<Page, string>();
  /** The open pages of Chrome whose target the browser did not tell (`targetInfo` timed out or failed). */
  private readonly untold = new Set<Page>();
  /**
   * Each target's opener as Chrome told it when turno first saw the page. Kept after the page
   * closes, so the pages it opened stay linked through it.
   */
  private readonly targets = new Map<string, string | undefined>();
  /** Attach mode: the pages open when turno attached. */
  private readonly preexisting = new WeakSet<Page>();
  /** The targets of those whose opener Chrome did not report, linked to one another (`related`). */
  private readonly unopened = new Set<string>();
  /**
   * Popup targets as Chrome reported them at creation, before Playwright publishes the page.
   * The opener is kept because Chrome may stop reporting it once the opener closes.
   */
  private readonly created = new Map<string, { opener: string; at: number; closed?: boolean }>();
  private readonly vaultClickNotes = new Map<string, { page: Page; origins: Set<string>; clear(): void }>();
  private readonly vaultClickProbes = new VaultClickWatches<{
    page: Page;
    rps: Map<string, Set<string>>;
    origins: Set<string>;
    probe: PasskeyProbe;
    dispose(): Promise<void>;
  }>();
  private vaultClickCache?: { stamp: string; sites: { site: VaultSite; rps: string[] }[] };
  /** Pages of a Chromium browser, whose protocol says whether a popup still reaches its opener. */
  private readonly chromiumPages = new WeakSet<Page>();
  /** Called each time a page opens a dialog (the call watchdog listens while a call runs). */
  private readonly dialogListeners = new Set<(page: Page) => void>();
  /** Where each page last showed a captcha or a check for a person: a person step there is for it. */
  private readonly challengeUrls = new WeakMap<Page, string>();
  /** The challenge check of each page's last load, until a result reports it. */
  private readonly challenges = new WeakMap<Page, Promise<PageChallenge | undefined>>();
  /** The strongest refused fetch or XHR of each page's own site (a `high` one over the last), until a result says it. */
  private readonly apiBlocks = new WeakMap<Page, Omit<ApiBlockEvent, "ts">>();
  /** The system's notifications of this session's browser (`notify.ts`), from its launch on. */
  private notifier: Notifier | undefined;
  /** Tells the person when the agent is done after a long run of calls. */
  private readonly runs = new RunWatch((steps, ms) =>
    this.notify("the agent is done", `It stopped using the browser after ${steps} steps in ${formatPause(ms)}.`),
  );
  /** The pause gate and the tabs of this browser: the live server, or a plain watch without it. */
  private readonly watch: BrowserWatch;
  /** The person step a call waits for in pieces (`step-wait.ts`), with the watch's pause. */
  private readonly steps: StepTable<StepResultOf>;
  /** How the person step in `steps` holds the browser, as `runStep` reports it (`stepHolds`). */
  private stepHold: { step?: OpenStep<StepResultOf>; since?: number; released: boolean } | undefined;

  constructor(
    private readonly host: {
      config: McpConfig;
      cliOptions: Record<string, unknown>;
      stock: UpstreamTool[];
      stockSchemas: ReadonlyMap<string, ZodObject>;
      /** Why each tool of a capability the server leaves out is refused (`defaultCaps`). */
      offTools: ReadonlyMap<string, string>;
      turno: Map<string, TurnoTool>;
      engine: Engine;
      identity?: IdentityRef;
      tuning: TuningFlags;
      redactor: Redactor;
      guard: VaultGuard;
      /** What the agent's scripts and routes may have left in the browser (`agent-code.ts`). */
      agentCode: AgentCode;
      /** Session cookie and token values, masked in every result (`storage-guard.ts`). */
      storage: StorageGuard;
      vaultStore?: SecretStore;
      /** Keeps the identity's vault values in `redactor` from the first call (`vault.ts`). */
      vaultRedaction?: VaultRedaction;
      /** Wins over identity.json `tabLocks` (tests); the defaults fill the rest. */
      tabLocks: Partial<TabLockPolicy>;
      stockTypes: ReadonlyMap<string, string>;
      providers?: Providers;
      live?: LiveServer;
      relay: boolean;
      /** identity.json `policy` as the server started (`policy.ts`). */
      policy?: IdentityPolicy;
      typeCodes: boolean;
      /** The identity's consent as the server started (`consent.ts`). */
      consent: boolean;
      /** browser_solve_captcha clicks a widget's checkbox itself, under consent (`captcha.ts`). */
      captchaClick: boolean;
      /** The identity's pace as the server started (`pace-gate.ts`). */
      pace?: PaceGate;
      /** `--engine` and `--attach`, for the engine the defaults resolve against. */
      engineFlags: EngineFlags;
      /** The memory pressure now, for `resources: "auto"`. */
      pressure: () => Promise<PressureLevel>;
      /** How page snapshots leave the server (`snapshot-compact.ts`). */
      snapshotForm: SnapshotForm;
      /** Candidates under a "not found" error (`nearest.ts`). */
      nearest: boolean;
      /** Person steps wait for changes instead of a 150 ms poll (`human-step.ts`). */
      changeWaits: boolean;
      /** No screenshot or PDF of a tab a secret went into, while it shows that origin (`capture-mask.ts`). */
      strictCaptures: boolean;
      /** Whether screenshots cover secret fields (`--capture-cover`, `capture-mask.ts`). */
      captureCover: boolean;
      /** The tabs a secret went into, for `strictCaptures`. */
      captureHolds: CaptureHolds;
      fastActions: boolean;
      /** The server's own `--caps`, when given: then it is the whole list. */
      caps?: readonly string[];
      /** What the environment offers natural language actions (`act-chain.ts`). */
      actFallback?: ActFallback;
      /** Where the captcha solver's key comes from, when this server lists browser_solve_captcha. */
      solver?: string;
      /** The NEEDS_AUTH this server's own check found last (`refuseWhileNeedsAuth`). */
      health: { needsAuth?: HealthRecord };
      /** How long the person's input must stop before an automatic pause ends (tests shorten it). */
      idleMs?: number;
    },
    private readonly title: (clientInfo: ClientInfo) => string,
  ) {
    super();
    this.watch = host.live ?? new PlainWatch();
    this.steps = stepTableOf(this.watch);
  }

  async initialize(clientInfo: ClientInfo): Promise<void> {
    this.clientInfo = clientInfo;
  }

  /**
   * The exit this server's rotation chose, once one launch chose it: every later browser goes out
   * through this row (`ExitPlan.pinned`), never the rotation's last row, which a hand login, a CDP
   * endpoint or a sticky TTL can move meanwhile. Undefined until a launch chose an exit, so a launch
   * that failed before the choice (an engine clash, a bad shape profile, a proxy flag with egress)
   * leaves the start for the next one. A launch that failed after the choice spent it: a retry
   * goes out through the same row instead of walking the rotation.
   */
  private exit: string | undefined;
  /** The kind of this server's first launch: `start` for a background server (`shareHost`). */
  private firstLaunch: LaunchKind = "server";

  /** This server is a new start of the rotation: its first browser takes the next exit. */
  newStart(): void {
    this.firstLaunch = "start";
  }

  /**
   * While set, this browser was launched for browser_login on a NEEDS_AUTH identity and no check
   * has passed since: every other call gets this NEEDS_AUTH, as with no browser.
   */
  private signInGate: HealthRecord | undefined;
  /** The check a refused call runs once the gate is older than the hold, shared by every such call. */
  private rechecking: Promise<void> | undefined;
  /** browser_login calls in flight: browser_close leaves the browser to them. */
  private signIns = 0;

  /**
   * A launch as a call sees it. browser_login is never refused for NEEDS_AUTH: when the launch it
   * joined failed the check, it launches again for the sign-in. Any other call is refused while
   * the browser waits for a sign-in (`signInGate`); once the gate is older than the hold, the call
   * runs the check again first, as a new launch would, and goes on when it passes.
   */
  private gated(launch: Promise<Running>, repair: boolean): Promise<Running> {
    if (repair)
      return launch.catch((error: unknown) => {
        if (error instanceof NeedsAuthError) return this.browser(true);
        throw error;
      });
    return launch.then(async (running) => {
      const identity = this.host.identity;
      const found = identity && healthCheckOf(identity);
      const state = gateState(this.signInGate, !!found && !found.detected);
      if (state === "open") this.signInGate = undefined;
      else if (state === "recheck" && found) {
        this.rechecking ??= this.checkAgain(running, found.check).finally(() => {
          this.rechecking = undefined;
        });
        await this.rechecking;
      }
      if (identity && this.signInGate) throw new NeedsAuthError(needsAuthMessage(identity.id, this.signInGate));
      return running;
    });
  }

  /**
   * The health check again in this browser, its tab kept out of the tab cap. NEEDS_AUTH closes
   * the browser to every call but browser_login; any other result opens it. A check that does not
   * run changes nothing, and a result that cannot be written still counts; both are logged.
   */
  private async checkAgain(running: Running, check: HealthCheck): Promise<void> {
    const identity = this.host.identity!;
    const log = (what: string, error: unknown) => {
      process.stderr.write(`turno-browser-mcp: the health check ${what}: ${String(error)}\n`);
    };
    let record: HealthRecord;
    running.governor.beginCall();
    try {
      record = await runHealthCheck(running.launched.context as unknown as HealthContext, check);
    } catch (error) {
      return log("did not run", error);
    } finally {
      await running.governor.afterCall().catch(() => {});
      running.governor.endCall();
    }
    try {
      writeHealth(identity.id, identity.env, record);
    } catch (error) {
      log("result was not written", error);
    }
    this.signInGate = record.status === "needs_auth" ? record : undefined;
    if (this.signInGate) this.host.health.needsAuth = record;
  }

  /**
   * After a successful browser_login that sent the form, on an identity whose own check last
   * found NEEDS_AUTH: the check runs again here, so a healthy identity pays nothing.
   */
  private async afterSignIn(running: Running, result: ToolResult): Promise<void> {
    const identity = this.host.identity;
    const found = identity && healthCheckOf(identity);
    const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    if (!found || found.detected || text.includes(NOT_SUBMITTED)) return;
    if (this.signInGate || readHealth(identity.id, identity.env)?.status === "needs_auth")
      await this.checkAgain(running, found.check);
  }

  /** The open browser as a call would get it: none, or the NEEDS_AUTH error while it waits for a sign-in. */
  private openBrowser(name: string): Promise<Running | NeedsAuthError | undefined> {
    if (!this.current) return Promise.resolve(undefined);
    return this.gated(this.current, name === "browser_login").catch((error: unknown) =>
      error instanceof NeedsAuthError ? error : undefined,
    );
  }

  /**
   * browser_close on a browser that waits for a sign-in: Chrome closes (and lets go of the
   * profile, so `turno browser login` can run) unless a browser_login is still at work in it.
   */
  private async closeGated(): Promise<ToolResult | undefined> {
    const launched = this.launched;
    if (!this.signInGate || this.signIns > 0 || !launched?.isOpen()) return undefined;
    await launched.close();
    return { content: [{ type: "text", text: "### Result\nClosed the browser, which was waiting for a sign-in." }] };
  }

  /** The flow recorder of a client session (identities only). */
  private recorderFor(session: string | undefined): FlowRecorder | undefined {
    const identity = this.host.identity;
    if (!identity) return undefined;
    const key = session ?? DIRECT_SESSION;
    let recorder = this.recorders.get(key);
    if (!recorder) {
      recorder = new FlowRecorder(
        identity,
        this.host.redactor,
        () => this.recordSettings?.flows === true,
        this.host.vaultStore,
      );
      this.recorders.set(key, recorder);
    }
    return recorder;
  }

  dynamicTools(): ToolSchemaJson[] {
    return this.live?.dynamicTools() ?? [];
  }

  /** Before `initialize` (a call that skipped it), the process cwd, as upstream falls back to. */
  private info(): ClientInfo {
    return this.clientInfo ?? { cwd: process.cwd(), clientName: "Playwright MCP" };
  }

  /** Where the message of a launch that waits under TURNO_BROWSER_MAX_BROWSERS goes: the call's progress. */
  private waitNote: ((message: string) => void) | undefined;
  /** Aborted when the server closes: a launch still waiting for a slot gives up its place. */
  private readonly closing = new AbortController();

  /** A slot under TURNO_BROWSER_MAX_BROWSERS (`browser-slots.ts`): past the cap, a launch waits its turn. */
  private slot(note: ((message: string) => void) | undefined): Promise<() => void> {
    const { engine, identity } = this.host;
    if (engine.id === "attach") return Promise.resolve(() => {});
    const label = identity?.id ?? "a browser with no identity";
    const onWait = (m: string, first: boolean) => {
      if (first) process.stderr.write(`turno-browser-mcp: ${m}\n`);
      note?.(m);
    };
    return browserSlot(label, identity?.env ?? process.env, onWait, this.closing.signal);
  }

  /**
   * The browser of this session, launched on first use and again after it closed. `repair`: the
   * launch is for browser_login, which a NEEDS_AUTH never refuses, since signing in is the fix.
   */
  private browser(repair = false): Promise<Running> {
    if (this.disposed) return Promise.reject(new Error("the session is closed"));
    if (this.current && this.launched && !this.launched.isOpen()) {
      // Closed (idle limit, crash) before Playwright reported it: let it go and launch again.
      const stale = this.current;
      this.current = undefined;
      this.live = undefined;
      this.launched = undefined;
      void stale.then(({ backend }) => backend.dispose()).catch(() => {});
    }
    if (this.current) {
      waitsFor(this.launchWait);
      return this.gated(this.current, repair);
    }
    const launchWait: LaunchWait = {};
    this.launchWait = launchWait;
    waitsFor(launchWait);
    const clientInfo = this.info();
    // The waiting note goes to the call that started the launch, not to a later one.
    const note = this.waitNote;
    const { config: hostConfig, cliOptions, stock, engine, identity } = this.host;
    let release: (() => void) | undefined;
    const promise = (async (): Promise<Running> => {
      if (identity) {
        // While the identity's background server runs, it alone launches its browser.
        refuseWhileBackground(identity);
        if (!repair) refuseWhileNeedsAuth(identity, this.host.health);
      }
      const settings = identity ? readIdentitySettings(identity.id, identity.env) : undefined;
      const located =
        identity && geolocationLaunchRefusal(identity.id, settings?.geolocation, this.host.agentCode.codeRan);
      if (located) throw new Error(located);
      const effective = await this.defaults(settings, hostConfig);
      this.notifier = new Notifier({ enabled: effective.notify.value === true, redactor: this.host.redactor });
      const tuning = resolveTuning(settings, this.host.tuning, effective);
      const locale = uiLocale(settings);
      const palette = identity ? paletteOf(identity.id, settings?.color) : undefined;
      this.showsStuck = presenceDraws(tuning.presence);
      this.showsNotch = presenceDraws(tuning.presence);
      // The low-resource preset's idle limit, unless the user set one (`resolveTuning`).
      const config =
        tuning.browserIdleMs === undefined
          ? hostConfig
          : { ...hostConfig, timeouts: { ...hostConfig.timeouts, idle: tuning.browserIdleMs } };
      const plan: RecordPlan & { flows: boolean } = {
        flows: effective.record.flows.value === true,
        screenshots: effective.record.screenshots.value === true,
        traces: effective.record.traces.value ?? false,
        ...(settings?.record?.maxSize ? { maxSize: settings.record.maxSize } : {}),
      };
      this.recordSettings = plan;
      const traces = identity && plan.traces;
      const title = this.title(clientInfo);
      const launchedAt = new Date().toISOString();
      launchWait.from = Date.now();
      release = await this.slot(note).finally(() => {
        launchWait.to = Date.now();
      });
      if (this.disposed) throw new Error("the server closed while its browser waited for a slot");
      // Only a launch before the server chose an exit can be a new start; every later one keeps
      // the server's own exit (`LaunchKind`, `ExitPlan`).
      const kept = this.exit;
      const launchKind = kept === undefined ? this.firstLaunch : "server";
      const launchStarted = performance.now();
      const launched = await engine.launch({
        // Playwright writes a trace's raw files to tracesDir as it records: an identity's
        // recording keeps them in its own folder instead of the workspace (`recordings.ts`).
        // The two refused flags come out whatever the source (`launch-hygiene.ts`).
        config: withoutRefusedLaunchOptions(
          traces
            ? {
                ...config,
                browser: {
                  ...config.browser,
                  launchOptions: {
                    ...config.browser.launchOptions,
                    tracesDir: tracesTmpDir(identity.id, identity.env),
                  },
                },
              }
            : config,
        ),
        clientInfo,
        cliOptions,
        title,
        tuning,
        // Proxy credentials read at launch leave no tool result or saved trace unredacted.
        secret: (value, label) => this.host.redactor.add(value, label),
        launchKind,
        exitPlan: {
          ...(kept === undefined ? {} : { pinned: kept }),
          chosen: (row) => {
            this.exit ??= row;
          },
        },
        ...(identity ? { identity } : {}),
      });
      // A browser turno did not launch (attach mode) holds no slot; its own does until it closes.
      if (launched.engine === "attach" || launched.userBrowser) release();
      else {
        launched.context.once("close", release);
        try {
          this.host.pace?.reload();
        } catch (error) {
          await launched.close().catch(() => {});
          throw error;
        }
      }
      const launchMs = Math.round(performance.now() - launchStarted);
      // The policy the server started with, against the engine a flag or identity.json picked.
      const clash = policyEngineClash(launched.engine, this.host.policy);
      if (clash) {
        await launched.close().catch(() => {});
        throw new Error(clash);
      }
      // The side panel in the agent's window (on by default with one, `side-panel.ts`): it opens
      // while the rest of the launch goes on, and before the agent's first call runs.
      const liveServer = this.host.live;
      const panelOpening =
        tuning.sidePanel && liveServer && launched.engine === "chrome" && !launched.userBrowser
          ? SidePanel.open(launched.context, {
              offer: (origin) => liveServer.panelOffer(origin),
              log: (line) => process.stderr.write(`turno-browser-mcp: ${line}\n`),
              ...(identity ? { env: identity.env } : {}),
            })
          : undefined;
      // Read mode has no layout to move over: humanize is off there, said once (`readModeHumanizeNote`).
      const readModeNote = readModeHumanizeNote(launched.engine, tuning.humanize);
      if (readModeNote && !this.readModeNoted) {
        this.readModeNoted = true;
        this.readModeNote = readModeNote;
        process.stderr.write(`turno-browser-mcp: ${readModeNote}\n`);
      }
      // Human-like input (`auto` by default): the input tools of this browser run on humanized tabs.
      const humanOptions = identity
        ? {
            persona: identity.id,
            challenged: adaptiveSites(identity.id, identity.env),
            watched: () => budgetWatched(identity.id, identity.env, settings?.health),
          }
        : {};
      // A shape profile may set humanize: the level the launch ran with wins over the host's copy.
      const humanTuning =
        launched.humanizeLevel !== undefined && launched.humanizeLevel !== tuning.humanize.level
          ? { ...tuning.humanize, level: launched.humanizeLevel as typeof tuning.humanize.level }
          : tuning.humanize;
      const input =
        humanTuning.level === "off" || launched.engine === "lightpanda"
          ? undefined
          : new HumanInput(humanTuning, humanOptions);
      // With humanize off too, a click lands inside its element rather than on its exact center,
      // at no cost (`HumanInput.offCenter`); read mode lays out no page to aim in. It also takes
      // the level a call asks for, so it gets the identity's persona and sites too.
      const aim =
        input ??
        (launched.engine === "lightpanda"
          ? undefined
          : new HumanInput({ ...tuning.humanize, level: "off" }, humanOptions));
      // Read mode and attach mode never use the identity's Chrome profile, so the profile's
      // health check, challenge log and resource rules do not apply to them. Camoufox keeps a
      // profile of its own, so they do.
      const profile = launched.engine !== "lightpanda" && launched.engine !== "attach" && launched.engine !== "webkit";
      // A refused fetch or XHR of a page's own site: the next result says so, in attach mode too, where only the
      // tabs the agent works in count (`works`, set with the tab governor) and nothing is logged (`watchApiBlocks`).
      let works: ((page: Page) => boolean) | undefined;
      const hears = (page: Page) => !launched.userBrowser || !!works?.(page);
      if (launched.engine !== "lightpanda")
        watchApiBlocks(launched.context, { hears }, (event, page, fresh) => {
          if (event.vendor || !this.apiBlocks.get(page)?.vendor) this.apiBlocks.set(page, event);
          if (fresh && event.vendor) this.notify("a person may be needed", `${event.site} ${CHALLENGE_SHOWS.block}.`);
          try {
            if (fresh && identity && profile)
              recordApiBlock(identity.id, identity.env, {
                ...event,
                engine: launched.engine,
                browser: launched.browser,
              });
          } catch {
            /* a refused fetch's line is best effort; a full disk must not break a tool call */
          }
        });
      if (identity && profile) {
        try {
          this.signInGate = await afterIdentityLaunch(
            identity,
            launched,
            this.host.health,
            repair,
            (event) => aim?.noteChallenge(event.site),
            (page, found) => this.challenges.set(page, found),
          );
        } catch (error) {
          await launched.close().catch(() => {});
          throw error;
        }
        this.checkExit(identity, launched, config, settings, effective);
      }
      const { BrowserBackend } = upstream().tools;
      const isCurrent = () => this.current === promise;
      let governor: TabGovernor | undefined;
      let attachTabs: AttachTabs | undefined;
      let sharing: TabSharing | undefined;
      let recording: Recording | undefined;
      let meter: BandwidthMeter | undefined;
      let unbindLive: (() => void) | undefined;
      const gone = () => {
        unbindLive?.();
        governor?.dispose();
        sharing?.dispose();
        if (isCurrent()) {
          this.current = undefined;
          this.live = undefined;
          this.launched = undefined;
        }
      };
      const sessionConfig = configForSession(config, cliOptions, tuning);
      let guard: NavigationGuard | undefined;
      let pace: PaceRoute | undefined;
      const idle = launched.idleTimer ? new CallIdleTimer(launched.idleTimer, () => launched.isOpen()) : undefined;
      // The agent cursor (on when someone can see this browser): the input tools move it. It wraps
      // the humanized tools, so it is the layer next to the page: humanize's pointer path runs
      // through the cursor's mouse and the arrow follows it step by step.
      const seenWindow = config.browser?.launchOptions?.headless !== true || launched.userBrowser === true;
      const cursor = resolveCursor(tuning.cursor, {
        headless: config.browser?.launchOptions?.headless === true && !launched.userBrowser,
        live: this.host.live !== undefined,
        engine: launched.engine,
      })
        ? // `on` draws the named arrow and the badge in the page; `auto` lets Chrome draw (`agent-cursor-cdp.ts`).
          new (tuning.cursor === "on" ? AgentCursor : BrowserDrawnCursor)({
            title,
            locale,
            ...(identity ? { identity: identity.id } : {}),
            // The palette, the stroke and, at balanced, the edge light; nothing at off (the default).
            ...presenceCursorOptions(tuning.presence, palette?.colors),
            ...(liveServer ? { ownOrigin: (origin: string) => liveServer.ownsOrigin(origin) } : {}),
            blocked: (page) => this.dialogIn(page) !== undefined,
            ...(this.host.live ? { onMark: this.host.live.mark.bind(this.host.live) } : {}),
            // A headless Chrome draws for the live view and the side panel, and for no one else: a
            // call that begins while neither is connected draws nothing. `on` and a window always draw.
            ...(tuning.cursor !== "on" && !seenWindow
              ? { watched: () => (liveServer ? liveServer.viewerCount + liveServer.panelCount > 0 : false) }
              : {}),
          })
        : undefined;
      const humanized = aim ? humanizeTools(stock, aim) : stock;
      // Every backend of this browser (each session's too, with "sharing": "tabs") runs these tools.
      const pathsOn = () => (currentCallLevel() ?? tuning.humanize.level) !== "off";
      const tools = cursor ? cursorTools(humanized, new CursorInput(cursor, pathsOn)) : humanized;
      let openers: CDPSession | undefined;
      const backend = new BrowserBackend(sessionConfig, launched.context, tools, {
        ...(idle ? { idleTimer: idle } : {}),
        dispose: async () => {
          gone();
          meter?.close();
          // The flows and the action cache written after the last results are on disk first.
          await writesSettled();
          await recording?.close().catch(() => {});
          await openers?.detach().catch(() => {});
          await launched.close();
        },
      });
      const chromium =
        launched.engine === "chrome" ||
        launched.engine === "attach" ||
        (launched.engine === "upstream" && launched.context.browser()?.browserType().name() === "chromium");
      openers = chromium ? await this.discoverOpeners(launched.context) : undefined;
      // Snapshots mask passwords, one-time codes, card fields and fields with a listed secret word.
      const masked = new WeakSet<Page>();
      const mask = (page: Page) => {
        if (masked.has(page)) return;
        masked.add(page);
        // First, so the masking's own read of the fields runs inside the bounded snapshot.
        boundSnapshots(page, (frames) => this.noteSilentFrames(page, frames));
        maskSnapshots(page, (fields) => this.noteFields(page, fields));
        // Every screenshot of it covers the fields with a value turno keeps out of results.
        coverCaptures(page, {
          check: (p) => {
            if (this.host.strictCaptures && this.host.captureHolds.holds(p)) throw new Error(STRICT_REFUSAL);
          },
          hides: (value) => this.host.redactor.covers(value),
          paints: this.host.captureCover,
          kept: (p) => this.host.guard.keptFields(p),
        });
        // The origins of its blank and srcdoc frames, for deciding a dialog's message at once.
        this.host.guard.observe(page);
        if (chromium) this.chromiumPages.add(page);
        // Upstream listens for dialogs on every page already, so these change nothing for the page.
        // A popup's opener: a dialog in the popup holds the opener's calls too (they share a
        // renderer), so the opener is known before the dialog is told about.
        const opener = Promise.resolve()
          .then(() => pageOpener(page))
          .then((o) => {
            if (o) this.openerOf.set(page, o);
          })
          .catch(() => {});
        // Its target and opener as the browser process says, read once: the raw opener id links
        // pages whose opener turno never saw (attach mode) or that closed since.
        const target = chromium ? targetInfo(page).then((info) => this.told(page, info)) : undefined;
        this.openerKnown.set(
          page,
          Promise.all([opener, target]).then(() => {}),
        );
        page.on("dialog", (dialog) => {
          // A dialog of a page that holds filled values, or of one whose scripts may reach such
          // a page (its popup or opener, a page or frame of its origin, a frame with a blank or
          // opaque origin): a script may have put a value in its message in a form no redaction
          // matches, so the message is withheld wherever it would show. Decided now, as the
          // dialog opens, on the dialog itself: this listener runs before upstream's (it is
          // added first), which reads the message for its modal state as the dialog shows.
          const withheld = this.host.guard.heldNear(page, (p) => this.openerOf.get(p));
          const message = dialog.message();
          if (withheld) dialog.message = () => WITHHELD_DIALOG_MESSAGE;
          this.openDialogs.set(page, [
            ...(this.openDialogs.get(page) ?? []),
            { type: dialog.type(), message: withheld ? "" : message, ...(withheld ? { withheld } : {}) },
          ]);
          this.dialogPages.add(page);
          void opener.then(() => {
            for (const listener of this.dialogListeners) listener(page);
          });
        });
        page.on("dialogclosed", () => {
          const left = (this.openDialogs.get(page) ?? []).slice(1);
          this.openDialogs.set(page, left);
          if (!left.length) this.dialogPages.delete(page);
        });
        page.once("close", () => {
          this.dialogPages.delete(page);
          this.untold.delete(page);
        });
      };
      for (const page of launched.context.pages()) {
        if (launched.engine === "attach") this.preexisting.add(page);
        mask(page);
      }
      launched.context.on("page", mask);
      this.host.agentCode.userBrowser = launched.userBrowser === true;
      // An identity's own Chrome profile keeps what a script left for a site across restarts, so
      // the origins a script of the agent reached are kept with the identity too.
      const keeper = this.host.identity;
      if (keeper && launched.engine === "chrome" && !launched.userBrowser)
        this.host.agentCode.persistTo(
          scriptOriginsFile(keeper.id, keeper.env),
          (origin) => `${names().identity("clear-site", keeper.id)} ${origin}`,
        );
      this.host.agentCode.watch(launched.context);
      // From the first request on, for every backend and view on this context (`unreadableBody`).
      finishedRequests(launched.context);
      try {
        await backend.initialize(clientInfo);
        this.hookUpstream(backend, launched.context, launched.engine);
        // Upstream sets its own routes (--allowed-origins, --blocked-origins) when it first builds
        // the tab list, not in initialize: built here, they come before the two routes below,
        // which then run first. Not in attach mode, which builds it later (its first newTab) so
        // the person's tabs are held from the start (`attach-tabs.ts`), and which has neither route.
        if (!launched.userBrowser) await backendContext(backend)?.ensureBrowserContext();
        // After upstream's own routes, so this one runs first and hands every request it does not
        // block or serve on to them.
        if (identity && profile) {
          const resources = await installResources(
            launched.context,
            tuning.resources,
            join(identityStateDir(identity.id, identity.env), "resource-cache"),
          );
          meter = new BandwidthMeter(identity.id, identity.env).attach(
            launched.context,
            (request) => resources?.served.has(request) ?? false,
          );
        }
        // In Chrome the guard stops before any route (`policy-guard.ts`). Elsewhere it is the last of
        // the routes set at launch (upstream's and the resource route above), so it runs before
        // those: Playwright runs the route registered last first. A route the agent adds later
        // (browser_route) would run before it, which is why the policy turns the network tools off
        // with allowedDomains.
        const patterns = hostPatterns(this.host.policy);
        // Registered only while something is paced or cools down: a route turns the browser's HTTP
        // cache off (`PaceRoute.sync`). A host the guard stops takes no slot (`stopped`).
        const gate = this.host.pace;
        if (gate) {
          const exempt = (page: Page, url: string) => guard?.reverting(page, url) ?? false;
          // With sessions sharing the browser, a tab's request is the acting call's of the session holding it.
          const caller = (page: Page, owner = sharing ? sharing.owner(page) : this.callers.at(-1)) =>
            owner !== undefined && this.callers.includes(owner) ? owner : undefined;
          pace = await new PaceRoute(launched.context, gate, caller, () => idle?.begin(), exempt).install();
        }
        if (patterns) {
          // With upstream's origin routes (which turn the cache off), a route of its own runs before them.
          const network = sessionConfig.network;
          const routed = !!(network?.allowedOrigins?.length || network?.blockedOrigins?.length);
          const installed = await NavigationGuard.install(launched.context, patterns, routed);
          if (pace) pace.stopped = (url) => installed.refuses(url);
          guard = installed;
        }
        // Never in read or attach mode: the engine refuses traces and screenshots there first.
        const idleLimit = idleMs(sessionConfig);
        if (identity && profile)
          recording = await Recording.open({
            identity,
            settings: plan,
            context: launched.context,
            redactor: this.host.redactor,
            guard: this.host.guard,
            title,
            ...(idleLimit ? { idleMs: idleLimit } : {}),
            beforeSave: async () => {
              await Promise.all(launched.context.pages().map((page) => this.readFields(page)));
            },
            dialogs: {
              holds: (page) => this.dialogIn(page) !== undefined,
              opens: (page, then) => {
                const listener = (p: Page) => {
                  if (this.family(p, page)) then();
                };
                this.dialogListeners.add(listener);
                return () => this.dialogListeners.delete(listener);
              },
            },
          });
      } catch (error) {
        await launched.close();
        throw error;
      }
      if (tuning.sharing === "tabs") {
        const forViews = viewConfig(sessionConfig);
        // A browser of the person's always has a window. A Chrome started elsewhere and reached
        // through --cdp-endpoint is asked once: it may be headless while the local options say it
        // is not, or the reverse. If it does not answer, the log says so and the options decide.
        const keepLastTab = launched.userBrowser
          ? true
          : config.browser?.cdpEndpoint
            ? await hasWindow(launched.context).catch((error: unknown) => {
                process.stderr.write(
                  `turno-browser-mcp: could not ask the browser whether it has a window, so the options decide: ${(error as Error).message}\n`,
                );
                return seenWindow;
              })
            : seenWindow;
        sharing = new TabSharing({
          context: launched.context,
          root: { backend, config: sessionConfig },
          policy: { ...DEFAULT_TAB_LOCKS, ...tuning.tabLocks, ...this.host.tabLocks },
          log: (line) => process.stderr.write(`turno-browser-mcp: ${line}\n`),
          keepLastTab,
          dropView: async (session, view) => {
            const running = await promise;
            try {
              if (running.devtools.get("a trace")?.has(session))
                await this.stopSharedTrace(running, view.backend, {}, session);
            } finally {
              try {
                await view.backend.dispose();
              } catch {
                process.stderr.write("turno-browser-mcp: could not dispose the shared tab session\n");
                // Disposal stops video and action recording. The trace has its own stop above.
                if ([...running.devtools].some(([kind, owners]) => kind !== "a trace" && owners.has(session)))
                  await launched.close();
              } finally {
                for (const kind of running.devtools.keys()) releaseRecording(running, kind, session);
              }
            }
          },
          createView: async () => {
            const config = viewConfig(forViews);
            const view = new BrowserBackend(config, launched.context, tools, {});
            await view.initialize(clientInfo);
            this.hookUpstream(view, launched.context, launched.engine);
            return { backend: view, config };
          },
        });
      }
      const shared = sharing;
      // What `status` shows of this browser (`runtime-stats.ts`): kept current as pages change.
      let report: (() => void) | undefined;
      governor = new TabGovernor(launched.context, tuning.tabs, {
        onChange: () => report?.(),
        current: () => backendContext(backend)?.currentTab()?.page,
        tabs: () =>
          backendContext(backend)
            ?.tabs()
            .map((t) => t.page) ?? [],
        ...(shared
          ? {
              protected: () => shared.protectedPages(),
              owner: (page) => shared.owner(page),
              adopt: (page) => shared.adopt(page),
            }
          : {}),
        ...(launched.userBrowser
          ? {
              ownedOnly: true,
              onOwn: (page) => {
                launched.own?.(page);
                attachTabs?.update();
              },
            }
          : {}),
      });
      governor.start();
      if (identity) {
        const stats = runtimeReport(identity.id, identity.env);
        stats.options([
          ...(this.host.nearest ? ["nearest"] : []),
          ...(this.host.changeWaits ? ["change-waits"] : []),
          ...(this.host.strictCaptures ? ["strict-captures"] : []),
          ...(this.host.captureCover ? [] : ["capture-cover-off"]),
        ]);
        const tabs = governor;
        report = () => {
          const navigated = tabs.lastNavigation();
          stats.set(this, {
            engine: launched.engine,
            pid: launched.pid ?? null,
            launchedAt,
            launchMs,
            pages: tabs.counts(),
            lastNavigationAt: navigated === undefined ? null : new Date(navigated).toISOString(),
          });
        };
        report();
        backend.once("disconnected", () => {
          report = undefined;
          stats.delete(this);
        });
      }
      if (launched.userBrowser) {
        // The evidence that a tab without an opener is the agent's: upstream creates each one
        // (the tab at connect, `browser_tabs` new, a navigation with no tab open) through this
        // context's `newPage`. A tab the user opens never comes through it.
        const tabs = governor;
        const context = launched.context;
        const newPage = context.newPage.bind(context);
        context.newPage = (async (...args: Parameters<typeof newPage>) => {
          const page = await newPage(...args);
          tabs.ownCreated(page);
          return page;
        }) as typeof context.newPage;
        // The person's tabs keep their file chooser and stay out of the console log from the moment
        // upstream makes a tab of them, which the first `newTab` below does for every open page.
        const upstreamTabs = backendContext(backend);
        works = (page: Page) => tabs.governs(page) || this.chosenUserTabs.has(page);
        if (upstreamTabs) {
          attachTabs = new AttachTabs(upstreamTabs, launched.context, works);
        }
        // The user's browser: the agent starts in a tab of its own, so its first navigation
        // never replaces one of the user's pages (upstream would pick the first open tab).
        try {
          const tab = await backendContext(backend)?.newTab();
          if (tab) governor.own(tab.page);
        } catch (error) {
          governor.dispose();
          await launched.close();
          throw error;
        }
      }
      // The watch (the live server, or a plain one without the live view) holds this browser
      // during a pause: the user's own, or a person step's.
      {
        const tabs = governor;
        let endIdle: (() => void) | undefined;
        unbindLive = this.watch.bind({
          context: launched.context,
          engine: launched.engine,
          userBrowser: launched.userBrowser === true,
          ...(shared ? { owner: (page) => shared.owner(page) } : {}),
          urlOf: (page) => tabs.parkedUrl(page) ?? page.url(),
          // While the user has the browser, the idle limit does not close it, the tab governor
          // parks and closes nothing (a popup the user opens stays), and no trace records it.
          onPause: async (cue) => {
            tabs.beginPause();
            endIdle = idle?.begin();
            await cursor?.setPaused(launched.context.pages(), true, cue, cursor.notch ? this.holdOf(cue) : {});
            await recording?.pauseForUser();
          },
          onResume: () => {
            endIdle?.();
            endIdle = undefined;
            tabs.endPause();
            detach(cursor?.setPaused(launched.context.pages(), false));
          },
          // The automatic pause became the person's: the notch says it waits for them, the ring goes.
          onKeep: () => {
            if (cursor?.notch) detach(cursor.setPaused(launched.context.pages(), true));
          },
        });
      }
      // Chrome's virtual authenticator for the vault's passkeys: Camoufox and read mode have none.
      const authenticators =
        launched.engine === "chrome" || launched.engine === "attach"
          ? new VaultAuthenticators(launched.context)
          : undefined;
      const watched = this.watchPasskeys(launched, governor, locale, authenticators);
      const sidePanel = await panelOpening;
      if (sidePanel) launched.context.browser()?.once("disconnected", () => void sidePanel.close());
      backend.on("dynamictoolschange", () => this.emit("dynamictoolschange"));
      backend.once("disconnected", () => {
        void authenticators?.closeAll();
        recording?.abandon();
        gone();
        void backend.dispose().catch(() => {});
      });
      if (isCurrent()) {
        this.live = backend;
        this.launched = launched;
        this.sharing = sharing;
      }
      return {
        backend,
        config: sessionConfig,
        launched,
        governor,
        tuning,
        ...(palette ? { palette } : {}),
        ...(attachTabs ? { attachTabs } : {}),
        ...(tuning.lowResources ? { memory: new MemoryWatch() } : {}),
        ...(idle ? { idle } : {}),
        ...(sharing ? { sharing } : {}),
        ...(recording ? { recording } : {}),
        // browser_login types through it too, at the level of the call.
        ...(aim ? { input: aim } : {}),
        ...(cursor ? { cursor } : {}),
        locale,
        ...(guard ? { guard } : {}),
        ...(pace ? { pace } : {}),
        ...(watched ? { passkeys: watched.watch, passkeyProbe: watched.probe } : {}),
        ...(authenticators ? { authenticators } : {}),
        devtools: new Map<string, Set<string>>(),
        traceDir:
          launched.tracesDir ??
          (traces
            ? tracesTmpDir(identity.id, identity.env)
            : resolve(upstream().tools.outputDir({ config, cwd: clientInfo.cwd }), "traces")),
        devtoolsStarting: new Map<string, number>(),
        pendingDevtools: new Set(),
        // A person can only type over the agent in a Chrome window: headless, they use the live
        // view, which pauses the agent itself. Camoufox has no utility world to listen from.
        ...(seenWindow && (launched.engine === "chrome" || launched.engine === "attach")
          ? { activity: new PageActivity((page) => this.dialogIn(page) !== undefined) }
          : {}),
        lastClick: effective.lastClick.value === true,
      };
    })();
    promise.catch(() => {
      release?.();
      if (this.current === promise) this.current = undefined;
    });
    this.current = promise;
    return this.gated(promise, repair);
  }

  /**
   * The defaults of this launch (`defaults.ts`): what the context says about the browser about
   * to start, resolved against identity.json and the server's flags.
   */
  private async defaults(settings: IdentitySettings | undefined, config: McpConfig): Promise<EffectiveSettings> {
    const { identity, engineFlags, tuning, live } = this.host;
    let choice = "default";
    try {
      choice = engineChoice(engineFlags, settings, identity?.env).kind;
    } catch {
      /* the engine's launch reports a setting that does not resolve */
    }
    const userArgs = (config.browser.launchOptions.args as string[] | undefined) ?? [];
    const ctx: DefaultsContext = {
      identity: identity !== undefined,
      headless: config.browser.launchOptions.headless === true,
      engine: choice === "default" ? "chrome" : choice,
      pressure: await this.host.pressure().catch(() => "normal" as const),
      ...(this.host.policy ? { policy: this.host.policy } : {}),
      serverUserAgent:
        config.browser.contextOptions?.userAgent !== undefined ||
        config.browser.launchOptions.proxy !== undefined ||
        userArgs.some((a) => a.startsWith("--user-agent") || a.startsWith("--proxy-server")),
      ...(identity ? { systemLocale: cachedSystemLocale() } : {}),
      ...(identity ? optional("detectedHealth", readDetectedHealth(identity.id, identity.env)) : {}),
      ...(this.host.caps ? { caps: this.host.caps } : {}),
      ...(this.host.actFallback ? { actFallback: this.host.actFallback } : {}),
      ...(identity ? { captchaKey: captchaKeyOf(identity.env) } : {}),
      serverProxy:
        config.browser.launchOptions.proxy !== undefined || userArgs.some((a) => a.startsWith("--proxy-server")),
      ...(identity && settings?.proxy === undefined ? { systemProxy: cachedSystemProxy() ?? null } : {}),
      notifyOff: notifyOffByEnv(identity?.env ?? process.env),
      consent: this.host.consent,
    };
    return resolveDefaults(settings, ctx, {
      ...(live ? { live: true } : { live: false }),
      ...(tuning.resources ? { resources: tuning.resources } : {}),
      ...(tuning.humanize ? { humanize: tuning.humanize } : {}),
      ...(tuning.sharing ? { sharing: tuning.sharing } : {}),
      ...(tuning.backgroundThrottling !== undefined ? { backgroundThrottling: tuning.backgroundThrottling } : {}),
    });
  }

  /** The CDP session that holds each throttled tab's CPU rate: Chrome drops the rate when it detaches. */
  private readonly throttled = new WeakMap<Page, CDPSession>();

  /** Runs `page`'s main thread `rate` times slower (`Emulation.setCPUThrottlingRate`); 1 ends it. */
  private async throttle(page: Page, rate: number): Promise<void> {
    let cdp = this.throttled.get(page);
    if (!cdp && rate === 1) return;
    cdp ??= await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    if (rate !== 1) this.throttled.set(page, cdp);
    else {
      this.throttled.delete(page);
      await cdp.detach().catch(() => {});
    }
  }

  /**
   * `session` is the client session mcpd put in the call's `_meta`. Only turno tools
   * see it; stock tools run exactly as before. Upstream's HTTP server (`--port`) never passes it.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    session?: string,
    sample?: Sampler,
    client?: string,
    progress?: Progress,
  ): Promise<ToolResult> {
    // A session that ended may call again with the same id (`session.ts`): its call starts once
    // the end is done, as the end drops the session's view of the tabs, a call's tabs with it.
    await this.ends.settled(session, signal);
    const json = !!(args._meta as { json?: boolean } | undefined)?.json;
    if (this.watch.gate.stopped && !(name === HUMAN_STEP_TOOL && args.continue))
      return errorResult(
        "The person stopped the agent via the relay. Resume at the machine before calling again.",
        json,
      );
    args = workspaceArgs(args);
    // A level in the call's `_meta.humanize` holds for everything the call does (`human-input.ts`).
    const asked = callHumanizeLevel(args);
    if (asked.error) return this.host.redactor.result(errorResult(asked.error, json));
    if (asked.level && currentCallLevel() !== asked.level)
      return await withHumanizeLevel(asked.level, () =>
        this.callTool(name, args, signal, session, sample, client, progress),
      );
    const meta = args._meta as { metrics?: unknown; dialog?: unknown } | undefined;
    // `do` asks with `_meta.dialog`: the result says which dialogs hold the session's tab (`### Dialog`).
    if (meta?.dialog === true) {
      const { dialog: _, ...rest } = meta;
      const result = await this.callTool(name, { ...args, _meta: rest }, signal, session, sample, client, progress);
      const section = await this.dialogSection(session);
      return section ? withLastText(result, section) : result;
    }
    if (name === "browser_handle_dialog" && typeof args.promptText === "string") {
      const page = await this.currentPageOf(session ?? DIRECT_SESSION).catch(() => undefined);
      const why = this.textRefusal(name, args, page);
      if (why) return this.host.redactor.result(errorResult(why, json));
    }
    if (meta?.metrics === true) {
      const { metrics: _, ...rest } = meta;
      const call = { ...args, _meta: rest };
      const running = await this.openBrowser(name);
      if (running instanceof Error) return errorResult(running.message, json);
      const page = await this.currentPageOf(session ?? DIRECT_SESSION);
      if (!running || !page)
        return errorResult("there is no tab to measure yet: open a page, then measure the next call", json);
      let meter: CpuMeter;
      try {
        meter = await CpuMeter.start(page, running.launched.engine);
      } catch (error) {
        return errorResult((error as Error).message, json);
      }
      // The call's phases come back with its CPU, under the result's `_meta` (`timing.ts`).
      const clock = new CallClock();
      const result = await withClock(clock, () =>
        this.callTool(name, call, signal, session, sample, client, progress),
      ).catch((e) => {
        meter.detach();
        throw e;
      });
      const measured = { ...result, _meta: { ...(result._meta as object | undefined), timing: clock.snapshot() } };
      return withLastText(measured, await meter.report());
    }
    const { cpuRate, ...others } = (args._meta ?? {}) as { cpuRate?: unknown };
    if (name === "browser_emulate_media" && cpuRate !== undefined) {
      const call = { ...args, _meta: others };
      const running = await this.openBrowser(name);
      if (running instanceof Error) return errorResult(running.message, json);
      const page = await this.currentPageOf(session ?? DIRECT_SESSION).catch(() => undefined);
      if (typeof cpuRate !== "number" || !(cpuRate >= 1)) return errorResult("_meta.cpuRate must be 1 or more", json);
      if (!running || !page) return errorResult("there is no tab to throttle yet: open a page first", json);
      try {
        await this.throttle(page, cpuRate);
      } catch (error) {
        const why = (error as Error).message.split("\n")[0];
        const engine = running.launched.engine;
        return errorResult(
          `CPU throttling needs Chrome (its DevTools Emulation domain), and this browser runs on ${engine}: ${why}`,
          json,
        );
      }
      if (Object.entries(call).some(([k, v]) => k !== "_meta" && v !== undefined))
        return await this.callTool(name, call, signal, session, sample, client, progress);
      return {
        content: [
          { type: "text", text: `### Result\nCPU ${cpuRate === 1 ? "not throttled" : `throttled ${cpuRate}x`}` },
        ],
      };
    }
    let limit: number | ScriptLimit;
    try {
      // A script may take long on purpose (a bulk fetch, a download): it has a limit of its own,
      // and the checks before and after it have the call limit.
      const env = this.host.identity?.env ?? process.env;
      limit = UNWATCHED_TOOLS.has(name)
        ? 0
        : SCRIPT_TOOLS.has(name)
          ? new ScriptLimit(callTimeoutMs(env), scriptTimeoutMs(env))
          : callTimeoutMs(env);
    } catch (error) {
      return errorResult((error as Error).message, json);
    }
    const key = session ?? DIRECT_SESSION;
    // The tab the call works on: a dialog there holds the call, one in another tab (another
    // session's, or one this session left) is not this call's to answer.
    let callPage: Page | undefined;
    // The watchdog's listener, for a dialog that opened before the tab was known.
    let wake: (() => void) | undefined;
    // The page of the call's tab family (its tab, the popups it opened, the page that opened it)
    // that shows a dialog: a popup's alert blocks its opener's scripts as well.
    const shown = (page: Page | undefined) => (page ? this.dialogIn(page) : undefined);
    const shows = (page: Page | undefined) => shown(page) !== undefined;
    const dialogs = () => {
      const page = callPage;
      return page
        ? [...this.dialogPages].flatMap((p) =>
            !p.isClosed() && this.family(p, page) ? (this.openDialogs.get(p) ?? []) : [],
          )
        : [];
    };
    const state: CallState = {
      started: performance.now(),
      tool: name,
      ...(typeof limit === "number" ? {} : { limit, dialogCutoff: dialogRecheck(dialogs) }),
      ...(this.touchesBrowser(name) && (!this.launched?.isOpen() || this.sharing?.hasTab(key) === false)
        ? { opensFrom: Date.now() }
        : {}),
    };
    // The client's own cancel marks the call as the watchdog's answer does.
    const cancel = () => {
      state.cancelled = true;
    };
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    void this.currentPageOf(key)
      .then((page) => {
        callPage = page;
        if (shows(page)) wake?.();
      })
      .catch(() => {});
    // The call's script calls: once the watchdog answers, the agent moves on without them.
    const scriptCalls = new Set<ScriptCall>();
    const acting = this.acts(name) && this.callers.push(key) > 0;
    // The call's clock: the one a measured call (`_meta.metrics`) made, or its own.
    const clock = currentClock() ?? new CallClock();
    const work = answeredCalls.run(scriptCalls, () =>
      calls.run(state, () =>
        withClock(clock, () => this.callUnwatched(name, args, signal, session, sample, client, progress)),
      ),
    );
    void work.finally(() => acting && this.callers.splice(this.callers.indexOf(key), 1)).catch(() => {});
    const answered = await watchCall(
      work,
      limit,
      // The person has the browser: the call waits for them by design.
      () => this.watch.paused || this.steps.running !== undefined,
      async (reason) => {
        // Marked before anything awaits: from here no stock action of the call starts, and one
        // that had not started was not run.
        state.answered = true;
        const notRun = !state.actionBegan && startsAction(name, args);
        for (const call of scriptCalls) call.answered();
        // What held the call, read together as it is answered, before anything is awaited: the part,
        // the phase and a script's limit may change while the answer looks up the page.
        const held: Held = {
          part: state.part ?? (state.opensFrom !== undefined && state.pageAt === undefined ? OPENING_PART : undefined),
          step: clock.phase,
          limitMs: typeof limit === "number" ? limit : limit.ms,
          ...(typeof limit === "number" ? {} : { script: limit.phase }),
        };
        return this.host.redactor.result(
          errorResult(
            // A tab call is held by the tab it is on now (a new one), never by a dialog it left.
            await this.stuck(
              name,
              key,
              reason,
              name === "browser_tabs" ? shown(await this.currentPageOf(key).catch(() => undefined)) : shown(callPage),
              held,
              notRun,
            ),
            json,
          ),
        );
      },
      // Answering the dialog may take a while (a navigation it lets go on); waiting tools wait.
      // browser_tabs new waits on no dialog of the tab it began on: it opens a tab apart from it,
      // and moves the session there only once that tab's page exists, so the tab the session is
      // on says nothing until then. The tab list it ends with does not wait on that dialog either
      // (tab-titles.ts).
      UNWATCHED_TOOLS.has(name) ||
        name === "browser_handle_dialog" ||
        (name === "browser_tabs" && args.action === "new")
        ? undefined
        : {
            open: () => shows(callPage),
            recheckNotice: state.dialogCutoff?.notice,
            // browser_tabs select and close can leave the tab they began on: a dialog there no
            // longer holds them, only one in the tab they are on now.
            ...(name === "browser_tabs"
              ? { stillHolds: async () => shows(await this.currentPageOf(key).catch(() => undefined)) }
              : {}),
            on: (listener) => {
              wake = listener;
              const own = (page: Page) => {
                if (callPage) {
                  if (this.family(page, callPage)) listener();
                  return;
                }
                // The call began before its tab existed (the first call launches the browser and
                // opens it): the tab is the current one now, when the dialog shows.
                void this.currentPageOf(key)
                  .then((now) => {
                    callPage ??= now;
                    if (callPage && this.family(page, callPage)) listener();
                  })
                  .catch(() => {});
              };
              this.dialogListeners.add(own);
              return () => this.dialogListeners.delete(own);
            },
          },
      // The call's own pace holds are the site's time, not the call's: they never count toward the limit.
      this.host.pace && { gate: this.host.pace, session: key },
      // When the person last gave the browser back: the limit counts again from then.
      () => this.watch.gate.endedAt,
      // Until the call has its page: the time a slot under TURNO_BROWSER_MAX_BROWSERS kept its
      // launch waiting still counts.
      (since, now) => {
        if (state.opensFrom === undefined) return undefined;
        const [from, to] = [Math.max(state.opensFrom, since), Math.min(state.pageAt ?? now, now)];
        let waited = 0;
        for (const slot of state.launches ?? [])
          if (slot.from !== undefined) waited += overlap(slot.from, slot.to ?? now, from, to);
        return { from, to, ms: Math.max(0, to - from - waited), done: state.pageAt !== undefined };
      },
      (expired) => {
        state.expired = expired;
      },
    );
    return answered;
  }

  /**
   * Points `backend` at the tab of its current tab's family that shows a dialog, when that is
   * another tab: upstream answers the dialog of the current tab only, and a popup's dialog would
   * otherwise stay open while the opener waits on it. Returns the note for the result: the
   * session works in that tab from then on, and the note says how to go back.
   */
  private toDialogTab(backend: Parameters<typeof backendContext>[0]): string | undefined {
    const ctx = backendContext(backend);
    const page = ctx?.currentTab()?.page;
    const shown = page ? this.dialogIn(page) : undefined;
    if (!ctx || !shown || shown === page) return undefined;
    const tabs = ctx.tabs();
    const to = tabs.findIndex((t) => t.page === shown);
    const from = tabs.findIndex((t) => t.page === page);
    if (to < 0) return undefined;
    ctx._setCurrentTab(tabs[to]!);
    return `The dialog showed in tab ${to}, ${shown.isClosed() ? "a popup" : `a popup (${shown.url()})`} of the tab this session was on, or the tab that opened it, so it was answered there and this session now works in tab ${to}.${from >= 0 ? ` browser_tabs select ${from} goes back to tab ${from}.` : ""}`;
  }

  /** The modal state of a dialog in another page of `page`'s tab family, which holds `page`'s scripts. */
  private heldModal(page: Page | undefined): string[] | undefined {
    const shown = page ? this.dialogIn(page) : undefined;
    if (!shown || shown === page) return undefined;
    return heldLines({ url: shown.url(), dialogs: this.openDialogs.get(shown) ?? [] }, false);
  }

  /**
   * `### Dialog` (`_meta.dialog`): one JSON line per dialog open in the session's tab, or in another
   * page of its family (`own` false), through the redactor as every result is. A message
   * `withheld` as the dialog opened (`heldNear`) has no `message`.
   */
  private async dialogSection(session: string | undefined): Promise<string | undefined> {
    const page = await this.currentPageOf(session ?? DIRECT_SESSION).catch(() => undefined);
    const shown = page ? this.dialogIn(page) : undefined;
    const dialogs = shown ? (this.openDialogs.get(shown) ?? []) : [];
    if (!shown || !dialogs.length) return undefined;
    const line = (d: OpenDialog) =>
      JSON.stringify({
        type: d.type,
        own: shown === page,
        url: shown.url(),
        ...(d.withheld ? { withheld: true } : { message: d.message }),
      });
    return this.host.redactor.text(`### Dialog\n${dialogs.map(line).join("\n")}`);
  }

  /**
   * Upstream answers a dialog that takes no text with the text dropped: said here instead, for a
   * call and a batch step alike.
   */
  private textRefusal(name: string, args: Record<string, unknown>, page: Page | undefined): string | undefined {
    if (name !== "browser_handle_dialog" || typeof args.promptText !== "string") return undefined;
    const shown = page ? this.dialogIn(page) : undefined;
    const type = shown ? this.openDialogs.get(shown)?.[0]?.type : undefined;
    if (!type || type === "prompt") return undefined;
    const article = /^[aeiou]/.test(type) ? "an" : "a";
    return `the open dialog is ${article} "${type}", which takes no text: answer it without promptText`;
  }

  /**
   * The first page of `page`'s tab family that shows a dialog, if any. A popup and its opener
   * share a renderer, so a dialog in one holds every script in the other: the field read, the
   * person's-input check and the recording screenshot skip them all alike.
   */
  private dialogIn(page: Page): Page | undefined {
    if ((this.openDialogs.get(page) ?? []).length) return page;
    for (const p of this.dialogPages) if (!p.isClosed() && this.family(p, page)) return p;
    return undefined;
  }

  /** The part the call that runs is in, for the watchdog's answer; undefined: the tool itself. */
  private pending(part?: string): void {
    const call = calls.getStore();
    if (call) call.part = part;
  }

  /** The script of the call that runs starts: it has the script limit (`ScriptLimit`). */
  private scriptStarted(): void {
    this.pending();
    calls.getStore()?.limit?.scriptStarted();
  }

  /**
   * The script of the call that runs returned: what follows (a page that never loads holds it)
   * has the call limit (`ScriptLimit`), and is named if it runs over.
   */
  private scriptReturned(): void {
    const limit = calls.getStore()?.limit;
    if (!limit || limit.phase === "after") return;
    this.pending("the read of the page's cookies and storage after the script");
    limit.scriptReturned();
  }

  /**
   * The storage guard's read after a call (`storage-guard.ts`). A dialog holds the scripts of the
   * pages that share its renderer, the read of their web storage with them: the read ends once a
   * dialog that holds the page shows (`holdsScripts`), now or while it reads, instead of running
   * out its time. Any other dialog leaves the read to go on, as with no dialog.
   */
  private async refreshStorage(
    context: BrowserContext,
    page: Page | undefined,
    scope?: ScriptStart,
  ): Promise<StorageSeen> {
    try {
      return await this.readStorage(context, page, scope);
    } finally {
      // The read stops watching pages and frames itself; this covers a read that threw.
      scope?.stop();
    }
  }

  private async readStorage(
    context: BrowserContext,
    page: Page | undefined,
    scope?: ScriptStart,
  ): Promise<StorageSeen> {
    if (!page || page.isClosed()) return await this.host.storage.refresh(context, page, undefined, scope);
    let listener: ((p: Page) => void) | undefined;
    const held = new Promise<void>((resolve) => {
      listener = (p) => {
        void this.holdsScripts(p, page).then((holds) => holds && resolve());
      };
      this.dialogListeners.add(listener);
      for (const p of this.dialogPages) if (!p.isClosed()) listener(p);
    });
    try {
      return await this.host.storage.refresh(context, page, held, scope);
    } finally {
      if (listener) this.dialogListeners.delete(listener);
    }
  }

  /**
   * A wait for a dialog in `page`'s tab family (`tab-titles.ts`): at once when one shows now.
   * `others`: only a dialog of another page of the family counts, not one of `page` itself.
   */
  private familyDialog(page: Page, others = false): FamilyDialogWait {
    const counts = (p: Page) => this.family(p, page) && !(others && p === page);
    const now = others
      ? [...this.dialogPages].some((p) => !p.isClosed() && counts(p))
      : this.dialogIn(page) !== undefined;
    if (now) return { shown: Promise.resolve(), stop: () => {} };
    let listener: ((p: Page) => void) | undefined;
    const shown = new Promise<void>((resolve) => {
      listener = (p) => {
        if (counts(p)) resolve();
      };
      this.dialogListeners.add(listener);
    });
    return { shown, stop: () => listener && this.dialogListeners.delete(listener) };
  }

  /**
   * Whether a dialog in `shown` surely holds the scripts of `page`, in a Chromium browser: every
   * frame of `shown` is of `page`'s origin by its URL, so whichever opened the dialog is too (a
   * frame of another site, or a blank one whose origin the URL does not say, rules it out), and
   * `shown` is `page`, or a page of its tab family still in its browsing context group, every
   * opener on the way to the family's first page still reachable (COOP or `noopener` give a popup a
   * group, and a renderer, of its own). Then the two share a renderer. Anything it cannot tell is
   * not held: the read runs as with no dialog. Another engine's renderers are not Chrome's, so a
   * dialog there never ends the read.
   */
  private async holdsScripts(shown: Page, page: Page): Promise<boolean> {
    if (!this.chromiumPages.has(page) || shown.isClosed()) return false;
    const origin = originOf(page.url());
    if (origin === undefined || !allFramesOf(shown, origin)) return false;
    if (shown === page) return true;
    if (!this.family(shown, page)) return false;
    for (const end of [shown, page]) {
      let at = end;
      for (let i = 0; i < 16; i++) {
        const up = this.openerOf.get(at);
        if (!up) break;
        if ((await reachesOpener(at)) !== true) return false;
        at = up;
      }
    }
    return true;
  }

  /** A page script's group, for the read after it (`ScriptStart`): the pages linked by opener. */
  private readonly scriptGroup: ScriptGroup = {
    recheckCutoff: () => calls.getStore()?.dialogCutoff?.wait(),
    known: async (pages) => {
      await Promise.all(pages.map((p) => this.openerKnown.get(p)));
      // Asked again, with more time, about each page the browser did not tell (a busy machine).
      await Promise.all([...this.untold].map(async (p) => this.told(p, await targetInfo(p, UNTOLD_ASK_MS))));
    },
    related: async (page, pages) => {
      const find = this.openerRoots();
      const target = this.targetOf.get(page);
      // A chain of openers that ends at a target never recorded may pass through a page whose target
      // was untold, which may have closed since.
      const dangles = (id: string | undefined) => !!id && !this.targets.has(find(id));
      return new Set(
        pages.filter((p) => {
          const other = this.targetOf.get(p);
          if (target && other && find(target) === find(other)) return true;
          // Otherwise a page counts when its target or the script page's is untold or dangles, or
          // as Playwright tells its opener (another engine's pages, an opener turno saw).
          const untold = this.untold.has(p) || this.untold.has(page) || dangles(other) || dangles(target);
          return untold || this.family(p, page);
        }),
      );
    },
    blankOrigin: (frame) => this.host.guard.blankOrigin(frame),
    writable: (page) => this.chromiumPages.has(page),
    openedIn: (page, started) => {
      const find = this.openerRoots();
      const target = this.untold.has(page) ? undefined : this.targetOf.get(page);
      // From Chrome's report, not the tabs: a popup has no page until its first load answers. With
      // the script page's target unknown, every window opened since counts.
      return [...this.created]
        .filter(([id, t]) => t.at >= started && (!target || find(id) === find(target)))
        .map(([, t]) => !!t.closed);
    },
    dialog: (page) => (this.openDialogs.get(page) ?? []).length > 0,
  };

  /**
   * The targets linked by opener as Chrome reported it, joined: a target's root. In attach mode,
   * the pages open before it whose opener Chrome did not report are one group.
   */
  private openerRoots(): (id: string) => string {
    const root = new Map<string, string>();
    const find = (id: string): string => {
      let at = id;
      while (root.get(at) && root.get(at) !== at) at = root.get(at) as string;
      return at;
    };
    const link = (id: string, to: string) => find(id) !== find(to) && root.set(find(id), find(to));
    for (const [id, openerId] of this.targets) if (openerId) link(id, openerId);
    for (const [id, t] of this.created) link(id, t.opener);
    const [first, ...rest] = this.unopened;
    for (const id of rest) if (first) link(id, first);
    return find;
  }

  /** Records what the browser told of `page`'s target, or that it told nothing. */
  private told(page: Page, info: Awaited<ReturnType<typeof targetInfo>>): void {
    if (!info) {
      if (!page.isClosed()) this.untold.add(page);
      return;
    }
    this.untold.delete(page);
    this.targetOf.set(page, info.targetId);
    const openerId = info.openerId ?? this.created.get(info.targetId)?.opener;
    this.targets.set(info.targetId, openerId);
    if (this.preexisting.has(page) && !openerId) this.unopened.add(info.targetId);
  }

  /** Records each page target's opener as Chrome reports it at creation (`created`), on a session it returns. */
  private async discoverOpeners(context: BrowserContext): Promise<CDPSession | undefined> {
    const cdp = await context
      .browser()
      ?.newBrowserCDPSession()
      .catch(() => undefined);
    if (!cdp) return undefined;
    const events = cdp as unknown as { on<T>(e: string, f: (x: T) => void): void };
    // Discovery lists existing targets before it starts reporting new ones.
    let discovering = true;
    events.on(
      "Target.targetCreated",
      ({ targetInfo: t }: { targetInfo: { targetId: string; type: string; openerId?: string } }) => {
        if (t.type !== "page" || !t.openerId) return;
        this.created.set(t.targetId, { opener: t.openerId, at: discovering ? -Infinity : performance.now() });
        // A page already told with no opener: the one reported here is the one it had.
        if (this.targets.has(t.targetId) && !this.targets.get(t.targetId)) this.targets.set(t.targetId, t.openerId);
      },
    );
    events.on("Target.targetDestroyed", ({ targetId }: { targetId: string }) => {
      const target = this.created.get(targetId);
      if (target) target.closed = true;
    });
    await cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
    discovering = false;
    return cdp;
  }

  /** Whether two pages share a first opener: a tab and the popups opened from it, at any depth. */
  private family(a: Page, b: Page): boolean {
    const root = (p: Page) => {
      let at = p;
      for (let i = 0; i < 16; i++) {
        const up = this.openerOf.get(at);
        if (!up) break;
        at = up;
      }
      return at;
    };
    return a === b || root(a) === root(b);
  }

  /** What the call watchdog answers for a call of `key` that ran over `limit`. */
  private async stuck(
    name: string,
    key: string,
    reason: "limit" | "dialog",
    shown: Page | undefined,
    held: Held,
    notRun: boolean,
  ): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    const page =
      shown ??
      (await Promise.race([
        this.currentPageOf(key).catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 500);
        }),
      ]));
    clearTimeout(timer);
    let url: string | undefined;
    try {
      url = page && !page.isClosed() ? page.url() : undefined;
    } catch {
      url = undefined;
    }
    return stuckMessage({
      tool: name,
      limitMs: held.limitMs,
      ...(held.script ? { phase: held.script } : {}),
      pending:
        held.part ??
        (held.script === "before" ? "the checks turno runs on the page before the script" : `${name} itself`),
      // The phase it was in, when no part is named: the action, the wait after it, the reads after the call.
      ...(held.part === undefined && held.step ? { step: held.step } : {}),
      ...(url ? { url } : {}),
      dialogs: page ? (this.openDialogs.get(page) ?? []) : [],
      reason,
      notRun,
    });
  }

  private async callUnwatched(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    session?: string,
    sample?: Sampler,
    client?: string,
    progress?: Progress,
  ): Promise<ToolResult> {
    if (client && session) this.clients.set(session, client);
    const started = performance.now();
    const at = Date.now();
    const trace: GateTrace = {};
    // The arguments as the agent wrote them, masks and all: what the live view's timeline shows.
    const shown = args;
    let refused: string | undefined;
    const endGuard = currentClock()?.start("guard");
    try {
      // The vault's values join the redactor before anything this call returns can show one.
      await this.host.vaultRedaction?.refresh();
      try {
        args = withUrlsRestored(args, this.host.redactor);
      } catch (error) {
        refused = (error as Error).message;
      }
      refused ??= this.refusePolicy(name, args);
    } finally {
      endGuard?.();
    }
    // browser_navigate waits for its pace slot before it navigates (`pace-route.ts`), its first too.
    if (!refused && this.host.pace?.paces && name === "browser_navigate" && typeof args.url === "string") {
      this.waitNote = progress && ((message) => progress(0, message));
      const running = await this.browser().catch(() => undefined);
      const url = args.url;
      refused = await timed("paceHold", async () => await running?.pace?.before(url, session ?? DIRECT_SESSION));
    }
    if (refused)
      return this.noteStep(
        name,
        shown,
        session,
        at,
        started,
        trace,
        this.sealed(errorResult(refused, !!(args._meta as { json?: boolean } | undefined)?.json)),
      );
    let result = await this.callLive(name, args, signal, session, sample, progress, trace);
    this.pending("the checks turno runs on the page after the call");
    calls.getStore()?.limit?.scriptReturned();
    // Every page snapshot leaves compact; browser_read returns its part as it was asked for.
    if (this.host.snapshotForm !== "full" && name !== "browser_read") result = compactResult(result);
    // A target that is not on the page: the elements nearest to it, read before the held page goes.
    if (this.host.nearest && result.isError)
      result = await timed("observe", () => this.withNearest(session, args, result));
    if (this.host.snapshotForm === "delta") {
      // A failed call may have changed the page all the same: the next action answers whole.
      if (result.isError) this.deltas.forget(session ?? DIRECT_SESSION);
      else result = this.withChanges(session, name, args, result);
    }
    // Every ref the session is shown, a failed batch's snapshot and a list of nearest elements too.
    if (this.host.nearest) this.seenRefs.saw(session ?? DIRECT_SESSION, textOf(result));
    if (this.touchesBrowser(name)) {
      // A person step is the person's time, not the agent's run.
      if (name === HUMAN_STEP_TOOL) this.runs.reset();
      else this.runs.call();
      const json = !!(args._meta as { json?: boolean } | undefined)?.json;
      result = await timed("observe", () => this.afterCall(name, args, result, session, started));
      result = await timed("guard", async () => {
        const policed = await this.afterPolicy(result, session, started, json);
        return await this.afterPace(name, policed, session ?? DIRECT_SESSION, started, json);
      });
      // After the policy: a call it turns into an error (the passkey page went to a host it does
      // not allow) still says how the passkey prompt went.
      const notes = (await this.current?.catch(() => undefined))?.passkeys?.takeNotes() ?? [];
      result = withPasskeyNotes(result, notes, json);
      const clickNote = this.vaultClickNotes.get(session ?? DIRECT_SESSION);
      if (clickNote) clickNote.clear();
      const notePage = clickNote ? await this.currentPageOf(session ?? DIRECT_SESSION) : undefined;
      if (clickNote && notePage === clickNote.page && clickNote.origins.has(originOf(notePage.url()) ?? ""))
        result = withTrailer(
          result,
          "Hint",
          "this page asks for a passkey: call browser_login with method passkey",
          "hint",
          json,
        );
      const framesNote = this.takeSilentFramesNote(await this.currentPageOf(session ?? DIRECT_SESSION));
      if (framesNote) result = withTrailer(result, "Frames", framesNote, "frames", json);
      if (this.exitNote) {
        result = withTrailer(result, "Proxy", this.exitNote, "proxy", json);
        this.exitNote = undefined;
      }
      if (this.readModeNote) {
        result = withTrailer(result, "Read mode", this.readModeNote, "readMode", json);
        this.readModeNote = undefined;
      }
      if (this.host.turno.has("browser_batch") && !this.refusePolicy("browser_batch", {})) {
        // A reader the server lists and the policy allows, for the hint's example.
        const reader = () =>
          (["browser_find", "browser_evaluate"] as const).find(
            (t) => (this.host.stockSchemas.has(t) || this.host.turno.has(t)) && !this.refusePolicy(t, {}),
          );
        const hint = this.batchHints.after(session ?? DIRECT_SESSION, name, !result.isError, reader);
        if (hint) result = withTrailer(result, "Hint", hint, "hint", json);
      }
    }
    const unread = this.host.vaultRedaction?.problem;
    if (unread)
      result = withTrailer(
        result,
        "Vault",
        `The identity's vault values could not be read (${unread}), so this result may show one. Tell the person; turno reads them again on a later call.`,
        "vault",
        !!(args._meta as { json?: boolean } | undefined)?.json,
      );
    // Every result and error of this server leaves through the redactor.
    return this.noteStep(name, shown, session, at, started, trace, this.sealed(result));
  }

  /** The redactor over a result, timed as its `serialize`, with the size the model reads noted (`timing.ts`). */
  private sealed(result: ToolResult): ToolResult {
    const clock = currentClock();
    const end = clock?.start("serialize");
    let sealed: ToolResult;
    try {
      sealed = this.host.redactor.result(result);
    } finally {
      end?.();
    }
    clock?.add("resultTokens", resultTokens(sealed));
    return sealed;
  }

  /** What the notch says of a pause: the step's words cleaned as the timeline cleans them, and the server's own rule for handing back. */
  private holdOf(cue: HumanCue | undefined): { text?: string; idleMs?: number } {
    const text = cue?.text ?? cue?.detail;
    const idleMs = this.watch.gate.paused?.idleMs;
    return { ...(text ? { text: this.stepLines().clean(text, 140) } : {}), ...(idleMs ? { idleMs } : {}) };
  }

  /** The live view's timeline, else one of this server's own (the notch's levels only). */
  private stepLines(): Timeline {
    if (!this.host.live && !this.ownSteps) this.ownSteps = new Timeline(this.host.redactor);
    return this.host.live?.timeline ?? (this.ownSteps as Timeline);
  }

  /** What a call does, for the notch: its kind, and what it works on as the timeline names it. None without the notch. */
  private doing(name: string, args: Record<string, unknown>, page: Page | undefined) {
    if (!this.showsNotch) return undefined;
    return doingOf(name, actionKind(name, args), this.stepLines().targetOf(name, args), page?.url());
  }

  /** A browser call's line in the live view's timeline, from its redacted result. */
  private noteStep(
    name: string,
    args: Record<string, unknown>,
    session: string | undefined,
    at: number,
    started: number,
    trace: GateTrace,
    result: ToolResult,
  ): ToolResult {
    if (!this.touchesBrowser(name)) return result;
    // The live view's timeline, else, at a presence level that draws in the page, one of this
    // server's own: it says when a session looks stuck. At off (the default) there is none.
    if (!this.host.live && this.showsStuck && !this.ownSteps) this.ownSteps = new Timeline(this.host.redactor);
    const timeline = this.host.live?.timeline ?? this.ownSteps;
    if (!timeline) return result;
    const key = session ?? DIRECT_SESSION;
    const client = this.clients.get(key) ?? this.clientInfo?.clientName;
    const ms = performance.now() - started;
    const timing = currentClock()?.snapshot();
    const entry = timeline.call({
      // When it ended: a call held for the person lands after the hand-back, in order.
      at: at + ms,
      ms,
      session: key,
      agent: client ? agentName(client) : "",
      tool: name,
      args,
      result,
      readOnly: this.readsOnly(name),
      ...(trace.held ? { held: trace.held } : {}),
      ...(timing ? { timing } : {}),
    });
    // The page shows what the timeline says: this call's session stuck, none, or another (as was).
    const now = timeline.stuck;
    if (this.showsStuck && entry.kind === "call" && (!now || now.session === entry.session)) {
      const stuck = now ? key : undefined;
      const why = now ? { target: now.target, count: now.count } : undefined;
      detach(this.current?.then((running) => running?.cursor?.setStuck(stuck, why)));
    }
    // A flow being recorded: the notch counts the steps it keeps.
    if (this.showsNotch && entry.kind === "call") {
      const steps = this.recorders.get(key)?.recording?.steps;
      detach(this.current?.then((running) => running?.cursor?.setRecording(key, steps)));
    }
    return result;
  }

  /** Why a call is refused before it runs: a capability left out, or the identity's policy (`policy.ts`). */
  private refusePolicy(name: string, args: Record<string, unknown>): string | undefined {
    const { policy, identity } = this.host;
    // A tool of a capability left out (in attach mode, the ones that act on the whole browser).
    const off = this.host.offTools.get(name);
    if (off) return off;
    // A URL that runs code is no navigation; a data: document only with a policy (`agent-code.ts`).
    const code = codeUrlRefusal(name, args, disabledTools(policy).has("browser_evaluate"));
    if (code) return code;
    // With or without a policy: no file argument reaches turno's own folders.
    const env = identity?.env ?? process.env;
    // Every identity's extension folders, as turno's own folders are kept for every identity. Only
    // the file of the identity in use must be valid: another's may be from a newer turno-browser.
    const extensions = () =>
      identityIdsWithSettings(env).flatMap((id) =>
        id === identity?.id ? (readIdentitySettings(id, env)?.extensions ?? []) : namedExtensionFolders(id, env),
      );
    const outside = workspaceRefusal(args);
    if (outside) return outside;
    const file = privateFileRefusal(name, workspaceArgs(args), this.info().cwd, env, extensions);
    if (file) return file;
    if (!policy || !identity) return undefined;
    return policyRefusal({ id: identity.id, policy }, name, args);
  }

  /**
   * After a browser call: a navigation the domain check stopped during the call makes the call
   * an error that names the host and the allowed list; one that happened between calls (a page's
   * own timer) is told in a last section of this result.
   */
  private async afterPolicy(
    result: ToolResult,
    session: string | undefined,
    started: number,
    json: boolean,
  ): Promise<ToolResult> {
    const running = await this.current?.catch(() => undefined);
    const guard = running?.guard;
    const { policy, identity } = this.host;
    if (!guard || !policy || !identity) return result;
    await guard.settled();
    const seen = guard.take();
    if (!seen.length) return result;
    const targets = [...new Set(seen.map((v) => v.target))].join(", ");
    const page = await this.currentPageOf(session ?? DIRECT_SESSION);
    const where = page ? ` The tab is on ${page.url()} now.` : "";
    const message = `${blockedMessage(identity.id, targets, policy)}${where}`;
    if (seen.some((v) => v.at >= started)) return errorResult(message, json);
    return withTrailer(result, "Policy", `Before this call: ${message}`, "policy", json);
  }

  /**
   * After a browser call: a request the pace stopped during a call that acts makes the call an error
   * with its reason and how many more it stopped, which keeps what the call returned (a script's own
   * result); what it held, or stopped otherwise, is told in a last section. After a browser_route
   * that added a route, the pace's route runs first again (never with the guard, which must:
   * browser_route is off with it).
   */
  private async afterPace(name: string, result: ToolResult, key: string, started: number, json: boolean) {
    const running = await this.current?.catch(() => undefined);
    if (running?.pace)
      result = {
        ...result,
        content: result.content.map((c) => (c.type === "text" ? { ...c, text: untag(String(c.text)) } : c)),
      };
    // Only after a route was added: a call that failed (its arguments) added none to run before.
    if (name === "browser_route" && !result.isError && !running?.guard) await running?.pace?.install();
    const events = running?.pace?.take(key) ?? [];
    const stopped = this.acts(name) ? events.filter((e) => e.error && e.at >= started) : [];
    if (stopped.length) {
      const more = stopped.length > 1 ? ` (${stopped.length - 1} more stopped as well)` : "";
      const error = errorResult(`${stopped[0]!.error}${more}`, json);
      if (result.isError) return error;
      const [first, ...rest] = result.content;
      if (!json || first?.type !== "text") return { ...error, content: [...error.content, ...result.content] };
      // In JSON, one document: the error's, with the call's own under `result` (as `withTrailer` nests a note).
      const text = String(first.text);
      const kept = (() => {
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return text;
        }
      })();
      const out = { isError: true, error: `${stopped[0]!.error}${more}`, result: kept };
      return { ...error, content: [{ type: "text", text: JSON.stringify(out, null, 2) }, ...rest] };
    }
    const text = paceLines(events, started);
    return text.length ? withTrailer(result, "Pace", text.join("\n"), "pace", json) : result;
  }

  /**
   * After a browser call, before the redactor: the sensitive fields of the tab it ended on are
   * read unless a snapshot of the call read them (the values join the redactor, whoever typed
   * them), credentials leave a network tool's output, and a challenge page is pointed out.
   */
  private async afterCall(
    name: string,
    args: Record<string, unknown>,
    result: ToolResult,
    session: string | undefined,
    started: number,
  ): Promise<ToolResult> {
    const json = !!(args._meta as { json?: boolean } | undefined)?.json;
    const page = await this.currentPageOf(session ?? DIRECT_SESSION);
    if (NETWORK_TOOLS.has(name) || name === CAPTURE_TOOL) result = redactNetworkResult(result);
    // Every request of a session leaves through the exit its launch chose: a network result names
    // that exit, so a table of requests says which network it was on. Never its server or secret.
    const exitName = this.launched?.exit;
    if (NETWORK_TOOLS.has(name) && exitName)
      result = withTrailer(
        result,
        "Exit",
        `this session's requests leave through the exit "${exitName}"`,
        "exit",
        json,
      );
    if (!page) return result;
    if ((this.fieldsRead.get(page) ?? -1) < started) await this.readFields(page);
    const check = this.challenges.get(page);
    const block = this.apiBlocks.get(page);
    this.apiBlocks.delete(page);
    // A challenge page says more than a refused request: it wins when there are both.
    const blockNote = () => (block ? withTrailer(result, "Challenge", apiBlockNote(block), "challenge", json) : result);
    if (!check) return blockNote();
    this.challenges.delete(page);
    let timer: NodeJS.Timeout | undefined;
    const event = await Promise.race([
      check,
      new Promise<undefined>((r) => {
        timer = setTimeout(() => r(undefined), CHALLENGE_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!event) return blockNote();
    // A session that ended is the agent's to sign in again: no person step cue, no notification.
    // A code page is a sign-in step, not a captcha: the person step that answers it is a plain one.
    // A site that cannot serve the page is the agent's to try again later: nothing for a person.
    if (event.kind !== "signed-out" && event.kind !== "code" && event.kind !== "unavailable")
      this.challengeUrls.set(page, page.url());
    const identity = this.host.identity;
    const codeInVault =
      event.kind === "code" &&
      identity !== undefined &&
      vaultAnswersCode(
        event,
        vaultTotpHosts(identity.id, identity.env),
        this.host.policy?.disabled?.includes("totp") === true,
      );
    const helper = event.kind === "code" && identity !== undefined ? codeHelperState(identity.env) : { set: false };
    const codeByHelper =
      event.kind === "code" &&
      identity !== undefined &&
      !codeInVault &&
      helperAnswersCode(
        event,
        vaultHostsWithoutTotp(identity.id, identity.env),
        this.host.policy?.disabled?.includes("totp") === true,
        helper.set,
      );
    const codeBy = codeInVault ? "vault" : codeByHelper ? "helper" : undefined;
    // A helper that cannot be used is said where the page's way changes: to the agent and the person.
    const helperProblem = codeBy === undefined ? helper.problem : undefined;
    if (needsPerson(event.kind, this.host.solver !== undefined || this.host.captchaClick, codeBy !== undefined))
      this.notify(
        "a person may be needed",
        `${event.site} ${CHALLENGE_SHOWS[event.kind]}.${helperProblem ? ` ${helperProblemNote(helperProblem)}` : ""}`,
      );
    return withTrailer(
      result,
      "Challenge",
      challengeNote(event, this.host.solver, codeBy, helperProblem, this.host.captchaClick),
      "challenge",
      json,
    );
  }

  /** Values of a page's sensitive fields join the redactor, shown as `[sensitive field]`. */
  /** Child frames that did not answer during a snapshot of `page`, for that session's result. */
  private noteSilentFrames(page: Page, frames: readonly Frame[]): void {
    const names = this.silentFrames.get(page) ?? new Set<string>();
    for (const f of frames) names.add(frameName(f));
    this.silentFrames.set(page, names);
    page.once("close", () => this.silentFrames.delete(page));
  }

  /** The note for the silent frames seen on `page` since the last one, once. */
  private takeSilentFramesNote(page: Page | undefined): string | undefined {
    const names = page ? this.silentFrames.get(page) : undefined;
    if (!page || !names?.size) return undefined;
    this.silentFrames.delete(page);
    const list = [...names].slice(0, 5).map((n) => `- ${n}`);
    // Only what turno saw: a frame busy for a while and one that never answers look the same here.
    return `A frame on this page did not answer within ${FRAME_ANSWER_MS / 1000} s, so its content is left out of the snapshot and its fields are not read:\n${list.join("\n")}`;
  }

  /** `before`: read before the call acted, so the read after it still runs. */
  private noteFields(page: Page, fields: readonly PageField[], before = false): void {
    if (!before) this.fieldsRead.set(page, performance.now());
    for (const f of fields)
      this.host.redactor.addField(f.value, SENSITIVE_MARK, f.kind === "one-time code" ? FIELD_CODE_MS : undefined);
  }

  private async readFields(page: Page, before = false): Promise<void> {
    // Behind an open dialog the read would wait until someone answers it; the next call reads them.
    if (page.isClosed() || this.dialogIn(page)) return;
    // A dialog that opens while the read is on its way holds it the same way: it ends the read.
    let stop: ((p: Page) => void) | undefined;
    const fields = await Promise.race([
      sensitiveFields(page).catch(() => []),
      new Promise<undefined>((resolve) => {
        stop = (p) => {
          if (this.family(p, page)) resolve(undefined);
        };
        this.dialogListeners.add(stop);
      }),
    ]).finally(() => {
      if (stop) this.dialogListeners.delete(stop);
    });
    if (fields) this.noteFields(page, fields, before);
  }

  /**
   * With a proxy in use (the identity's, the server's own or the system's), looks up where it
   * exits, in the background, and keeps what does not match the identity's time zone or locale
   * for the next result and the server's log. A PAC file or auto discovery is not resolved, so
   * those are not checked.
   */
  private checkExit(
    identity: IdentityRef,
    launched: LaunchedBrowser,
    config: McpConfig,
    settings: IdentitySettings | undefined,
    effective: EffectiveSettings,
  ): void {
    const own = config.browser.launchOptions.proxy as ExitProxy | undefined;
    const system = effective.proxy.origin.from === "auto" && effective.proxy.value ? cachedSystemProxy() : undefined;
    const proxy = launched.proxy ?? own ?? (system?.server ? { server: system.server } : undefined);
    if (!proxy) return;
    const locale = typeof effective.locale.value === "string" ? effective.locale.value : settings?.languages?.[0];
    void checkExit(identity, proxy, presentedOf(settings, locale)).then((problems) => {
      if (!problems.length) return;
      const note = `Sites see this browser's proxy address; ${problems.join("; ")}. A site can read the difference.`;
      process.stderr.write(`turno-browser-mcp: ${note}\n`);
      this.exitNote = note;
    });
  }

  /**
   * Chains the redactor into upstream's own (`redactSecrets`), which every text result, written
   * file (a snapshot or a network request saved with `filename`) and session log line passes
   * through, and, while a network tool runs, the credential rules of `network-redact.ts`; while
   * browser_storage_state runs, the file it writes has its session values masked.
   *
   * Every stock call of the backend (a batch step, an act step and a shared view's call too)
   * then reads the browser's cookies and the page's web storage, so their session values join the
   * redactor before the result leaves (`storage-guard.ts`); the storage tools' own lines are
   * masked, and a mask in a storage write stands for the value it hides.
   */
  private hookUpstream(
    backend: BrowserBackendInstance,
    browserContext: BrowserContext,
    engine: LaunchedBrowser["engine"],
  ): void {
    const context = backendContext(backend);
    if (context) {
      relayRejections(context);
      scopeWorkspaceFile(context);
    }
    if (!context || typeof context.redactSecrets !== "function") return;
    const own = context.redactSecrets.bind(context);
    let network = 0;
    let state = 0;
    context.redactSecrets = (text) => {
      let out = own(text);
      if (network) out = redactNetworkText(out);
      if (state) out = maskStorageStateText(out);
      return this.host.redactor.text(out);
    };
    const storage = this.host.storage;
    storage.patchRestore(browserContext);
    // Requests whose response body has ended, or that failed: a body not in here is still arriving.
    const finished = finishedRequests(browserContext);
    const page = () => context.currentTab()?.page;
    // The adaptive wait after an action (`action-wait.ts`) needs patchright's utility world:
    // Camoufox runs on stock Playwright and Lightpanda has no rendering, so they keep upstream's.
    const adaptive = engine !== "camoufox" && engine !== "lightpanda" && engine !== "webkit";
    // How each wait after an action ended, per page, for the call that ran it (`turno.wait`).
    const waits = new WeakMap<object, SettleReport[]>();
    const call = backend.callTool.bind(backend);
    backend.callTool = async (name, args, signal) => {
      for (const tab of context.tabs()) {
        installFamilyTitleRace(tab, (p) => this.familyDialog(p));
        if (adaptive)
          installAdaptiveWait(
            tab,
            (report) => {
              const list = waits.get(tab.page);
              if (list) list.push(report);
              else waits.set(tab.page, [report]);
            },
            () => this.dialogIn(tab.page) !== undefined,
          );
      }
      const json = !!(args._meta as { json?: boolean } | undefined)?.json;
      const acting = context.currentTab()?.page;
      if (acting) waits.delete(acting);
      const counted = NETWORK_TOOLS.has(name);
      const saving = name === "browser_storage_state";
      let callArgs = args;
      if (STORAGE_WRITE_TOOLS.has(name)) {
        const unmasked = await timed("guard", () => storage.unmaskWrite(name, args, browserContext, page()));
        if ("error" in unmasked)
          return errorResult(unmasked.error, !!(args._meta as { json?: boolean } | undefined)?.json);
        callArgs = unmasked.args;
      }
      if (name === "browser_network_request") {
        const missing =
          (await missingResponse(context.currentTab(), args)) ??
          (await unreadableBody(context.currentTab(), args, finished));
        if (missing) return errorResult(missing, json);
      }
      // A file the call writes is redacted as it is written: the values must be known before.
      if (saving || typeof args.filename === "string")
        await timed("guard", () => this.refreshStorage(browserContext, page()));
      // browser_evaluate's file holds what the script returns, so it is written after the read
      // that follows the script, not by upstream during the call (`saveScriptResult`).
      let saveTo: string | undefined;
      if (name === "browser_evaluate" && typeof args.filename === "string") {
        try {
          const { relativeTo, roots } = this.writtenFiles(args);
          await checkWrite(resolve(relativeTo, args.filename), [workspaceRoot(this.info().cwd), ...roots]);
          saveTo = await context.workspaceFile(args.filename, relativeTo);
        } catch (error) {
          return errorResult(error instanceof Error ? error.message : String(error), json);
        }
        const { filename: _, ...rest } = callArgs;
        callArgs = rest;
      }
      const scope =
        name === "browser_evaluate"
          ? new ScriptStart(browserContext, page(), this.scriptGroup, calls.getStore()?.started)
          : undefined;
      if (counted) network++;
      if (saving) state++;
      let result: ToolResult;
      let seen: StorageSeen;
      // The watcher stops on every way out, as in browser_evaluate_page.
      try {
        try {
          await scope?.writes?.ready();
          // The call's mark, checked with nothing awaited between it and upstream's call.
          const over = stockAction.getStore() ? refuseEnded(name, callArgs, true) : undefined;
          if (over) return errorResult(over, json);
          if (SCRIPT_TOOLS.has(name)) this.scriptStarted();
          result = await listOnceMore(
            name,
            callArgs,
            () => call(name, callArgs, signal),
            () => isOpen(browserContext),
          );
        } finally {
          if (counted) network--;
          if (saving) state--;
        }
        if (SCRIPT_TOOLS.has(name)) this.scriptReturned();
        // The read of the fields after the call runs beside the storage read, not after it; both
        // end before the result goes on to be masked.
        const fields = this.fieldsAfterCall();
        try {
          seen = await timed("guard", () => this.refreshStorage(browserContext, page(), scope));
        } finally {
          // A storage read that throws still leaves the field read ended (it never throws itself).
          if (fields) await timed("observe", () => fields);
        }
      } finally {
        scope?.stop();
      }
      const rebuilt = !seen.complete && SCRIPT_TOOLS.has(name);
      if (rebuilt) {
        const empty = seen.held ? emptyScriptResult(name, result, json) : undefined;
        if (!empty) return unreadScriptResult(name, result, json, stalledTab(seen, context), seen.opened);
        result = empty;
      }
      const masked = saveTo
        ? await this.saveScriptResult(context, result, saveTo, args, json)
        : storage.maskResult(name, result, seen);
      const reports = acting ? waits.get(acting) : undefined;
      if (acting) waits.delete(acting);
      // In JSON, how the wait after the action ended: its time, outcome and requests (`action-wait.ts`).
      if (!json || !reports?.length || rebuilt) return masked;
      return withNote(masked, waitNote(reports), true, "wait", reports.length === 1 ? reports[0] : reports);
    };
  }

  /**
   * The read of the fields `afterCall` would make, started now on the page it would read, when
   * this backend call is the tool call itself (`fieldsAfter`) and nothing during the call read
   * them (a snapshot). Its `fieldsRead` mark then spares `afterCall` its own read.
   */
  private fieldsAfterCall(): Promise<void> | undefined {
    const page = fieldsAfter.getStore()?.();
    const started = calls.getStore()?.started;
    if (!page || started === undefined || (this.fieldsRead.get(page) ?? -1) >= started) return undefined;
    return this.readFields(page);
  }

  /** Runs a stock call's backend call; one that is the tool call itself names the page `afterCall` reads. */
  private backendCall(
    step: boolean | undefined,
    page: (() => Page | undefined) | undefined,
    call: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    return step || !page ? call() : fieldsAfter.run(page, call);
  }

  /** Refuses sensitive typing or returns the one-time codes the identity allows. */
  private async refuseSensitive(
    name: string,
    args: Record<string, unknown>,
    page: Page | undefined,
    options: { fromSecretStore?: boolean },
    session: string,
    reads: TargetReads,
    lastClick: boolean,
  ): Promise<string | CodeWrite[] | undefined> {
    // A check that has no page to read its target on lets nothing through it would have read.
    const checked = (name === "browser_click" && lastClick) || TYPING_TOOLS.has(name);
    if (!page) return checked && namesTarget(args) ? noPageRefusal(name) : undefined;
    // One time for the call's checks, however many targets they read (`Deadline`).
    const by = reads.deadline(this.actionTimeout());
    if (name === "browser_click") return lastClick ? await this.refuseLastClick(args, page, reads, by) : undefined;
    // A flow's value from the secret store goes nowhere code of the agent may reach, as browser_login's.
    if (options.fromSecretStore) {
      // Its sites count as filled from now on (`AgentCode.filled`), before anything can await.
      this.host.agentCode.filled(page);
      return await this.host.agentCode.refusal(page, `${name} with a value from the secret store`, session);
    }
    if (!TYPING_TOOLS.has(name)) return undefined;
    const codes: CodeWrite[] = [];
    const onCode = this.host.typeCodes ? (write: CodeWrite) => codes.push(write) : undefined;
    // A check that fails is not a field found harmless: nothing is typed (`unreadFieldRefusal`).
    const kind = await typesIntoSensitive(page, name, args, by, onCode, reads).catch((error: unknown) => ({
      unread: error instanceof Error ? error.message.split("\n")[0]! : String(error),
    }));
    if (typeof kind === "object") return "error" in kind ? kind.error : unreadFieldRefusal(name, kind.unread);
    return kind ? sensitiveRefusal(name, kind) : codes.length ? codes : undefined;
  }

  /** A click that buys, sends, publishes or deletes is left to the person (`last-click.ts`). */
  private async refuseLastClick(
    args: Record<string, unknown>,
    page: Page,
    reads: TargetReads,
    by: Deadline,
  ): Promise<string | undefined> {
    if (typeof args.target !== "string") return undefined;
    // No read, no click (`TargetReads.judge`): a target that is not on the page gets the click's
    // own error, one the page does not let be read is refused, and neither is clicked.
    const judged = await reads.judge(page, args.target, true, by);
    if ("error" in judged) return judged.error;
    if ("unread" in judged) return unreadClickRefusal(judged.unread);
    const click = judged.read.click ? classifyClick(judged.read.click) : undefined;
    if (!click) return undefined;
    return lastClickRefusal({
      click,
      target: args.target,
      ...(typeof args.element === "string" ? { element: args.element } : {}),
      identity: this.host.identity?.id,
    });
  }

  /** How long Playwright's action waits for its element (`--timeout-action`, 5 s by default). */
  private actionTimeout(): number {
    // Upstream's config has it (`--timeout-action`); the type this package declares for it does not.
    const ms = (this.host.config.timeouts as { action?: unknown } | undefined)?.action;
    return typeof ms === "number" && ms > 0 ? ms : DEFAULT_ACTION_TIMEOUT_MS;
  }

  /** The click's read is the flow capture's too, for a ref (`TargetReads.click`). */
  private async lastClickOf(page: Page, target: string, reads: TargetReads): Promise<LastClick | undefined> {
    const read = await reads.click(page, target);
    return read ? classifyClick(read) : undefined;
  }

  /** A notification of the system, when they are on (`notify.ts`): "turno · shop: <what>". */
  private notify(what: string, body: string): void {
    this.notifier?.send({ title: `turno · ${this.host.identity?.id ?? "browser"}: ${what}`, body });
  }

  /** True when a call needs the browser, so a pause holds it. */
  private touchesBrowser(name: string): boolean {
    const tool = this.host.turno.get(name);
    return tool ? tool.browser !== false : true;
  }

  /**
   * A call through the pause gate (`live.ts`): it runs at once unless the user paused the agent
   * (the live view) or a person step holds the browser; then it waits, and on resume it runs, or
   * returns an error with a fresh snapshot when the browser changed and the call does more than
   * read. A person step itself is not counted as a call in flight: it waits for those.
   *
   * A browser call's result also says how a page's passkey prompt went (`passkey.ts`), once: the
   * call that was running when the prompt started waits for the person's step to end first.
   */
  private async callLive(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    session: string | undefined,
    sample?: Sampler,
    progress?: Progress,
    trace: GateTrace = {},
  ): Promise<ToolResult> {
    if (!this.touchesBrowser(name)) return await this.callAny(name, args, signal, session, sample, progress);
    return await this.callGated(name, args, signal, session, sample, progress, trace);
  }

  private async callGated(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    session: string | undefined,
    sample?: Sampler,
    progress?: Progress,
    trace: GateTrace = {},
  ): Promise<ToolResult> {
    const watch = this.watch;
    const step = name === HUMAN_STEP_TOOL;
    const json = !!(args._meta as { json?: boolean } | undefined)?.json;
    const key = session ?? DIRECT_SESSION;
    // A step call while a step is open (to wait for it, or to be told one is open) is not held
    // behind the step it is about.
    if (step && (this.steps.running || (args.continue !== undefined && args.continue !== false)))
      return await this.callAny(name, args, signal, session, sample, progress);
    // The person typing, clicking or scrolling in the agent's window since its last call takes
    // the controls: this call waits until they stop (`page-activity.ts`).
    if (!step) {
      this.pending("the check for the person's own input in the window, before the call");
      await this.collision(key);
    }
    this.pending();
    const outcome = await watch.gate.wait(watch.waitMs, signal);
    if (outcome.kind === "stopped")
      return errorResult(
        "The person stopped the agent via the relay. Resume at the machine before calling again.",
        json,
      );
    if (outcome.kind === "timeout")
      return errorResult(
        outcome.auto
          ? stillUsingMessage(name, outcome.pausedMs, outcome.by)
          : timeoutMessage(this.host.identity?.id ?? "", name, outcome.pausedMs, outcome.by, watch.waitMs),
        json,
      );
    if (outcome.kind === "aborted") return errorResult(`${name} was cancelled while the user had the browser`, json);
    const client = this.clients.get(key) ?? this.clientInfo?.clientName;
    const begun = step
      ? () => {}
      : watch.begin({ tool: name, args, session: key, agent: client ? agentName(client) : "" });
    const end = () => {
      begun();
      if (!step) this.agentDoneAt = Date.now();
    };
    try {
      if (outcome.kind === "open") {
        this.pending(PASSKEY_WATCH);
        const armed = step ? undefined : await this.armPasskeys(name, key);
        this.pending();
        if (typeof armed === "string") return errorResult(armed, json);
        const disarm = armed;
        if (name === "browser_login") {
          const page = await this.currentPageOf(key);
          await Promise.all(
            this.vaultClickProbes
              .values()
              .filter((p) => p.page === page)
              .map((p) => p.probe.disableCancellation(p.page)),
          );
        }
        const clickWatch = name === "browser_click" ? await this.watchVaultClick(key) : undefined;
        let result: ToolResult;
        try {
          result = await this.callAny(name, args, signal, session, sample, progress);
        } finally {
          clickWatch?.close();
          disarm?.();
        }
        this.pending("the checks turno runs on the page after the call");
        const passkey = step ? undefined : (await this.current?.catch(() => undefined))?.passkeys?.running;
        const open = passkey ? this.steps.running : undefined;
        if (open) {
          // Done first: the person's step waits for the calls in flight before it shows its banner.
          end();
          // As a step call waits: one piece, then the agent continues with browser_request_human.
          const waited = await this.steps.wait(open, DEFAULT_STEP_WAIT_MS, {
            ...(signal ? { signal } : {}),
            ...(progress ? { progress: stepProgress(progress) } : {}),
          });
          if (waited.kind === "ended") return result;
          const { text, data } = stillWaiting(open, waited.elapsedMs);
          return withNote(result, text, json, "step", json ? data : text);
        }
        const paused = watch.gate.paused;
        if (!paused || step) return result;
        return withNote(result, pausedWhileRunningNote(paused.step), json);
      }
      const beforePage = watch.lastPage(key);
      const afterPage = beforePage ? await this.currentPageOf(key) : undefined;
      const after = await watch.tabStates();
      const { changed, lines } = describeChanges(
        outcome.before,
        after,
        beforePage ? watch.idOf(beforePage) : undefined,
        afterPage ? watch.idOf(afterPage) : undefined,
        outcome.inputs,
        outcome.pageInputs,
      );
      const note = {
        pausedMs: outcome.pausedMs,
        by: outcome.by,
        step: outcome.step,
        auto: outcome.auto,
        lines,
        tool: name,
        recordingFlow: this.recorderFor(session)?.recording !== undefined,
      };
      if (!changed || this.readsOnly(name)) {
        trace.held = { ran: true };
        const result = await this.callAny(name, args, signal, session, sample, progress);
        return withNote(result, resumeNote({ ...note, ran: true }), json);
      }
      trace.held = { ran: false };
      // A call that was not run is an error, so a client that reads only the outcome (a script,
      // turno browser do) does not take it for done.
      const notRun = `### Error\n${name} was not run: ${outcome.step ? "the person" : "the user"} changed the browser while you waited (below).`;
      if (!this.launched?.isOpen()) {
        const text = `${notRun}\n\n${resumeNote({ ...note, ran: false, noBrowser: true })}`;
        return errorResultOf(json ? JSON.stringify({ isError: true, error: text }, null, 2) : text);
      }
      const snapshot = await this.callAny("browser_snapshot", {}, signal, session);
      const noted = withNote(snapshot, resumeNote({ ...note, ran: false }), json);
      return { ...(json ? noted : withNote(noted, notRun, false)), isError: true };
    } finally {
      end();
      if (!step) {
        this.pending("the check for the person's own input in the window, after the call");
        await this.armActivity(key);
      }
    }
  }

  /** When the agent last had the browser: the end of its latest call (epoch ms). */
  private agentDoneAt = 0;

  /** Counts the person's input on the session's tab from now (`page-activity.ts`). */
  private async armActivity(key: string): Promise<void> {
    const running = await this.current?.catch(() => undefined);
    if (!running?.activity || !running.launched.isOpen()) return;
    await running.activity.arm(await this.currentPageOf(key)).catch(() => {});
  }

  /**
   * The person clicked, typed or scrolled in the agent's window after its last call: an
   * automatic pause, which ends once their input has stopped (`live.ts`). Not while another call
   * runs, since the agent's own input then looks the same.
   */
  private async collision(key: string): Promise<void> {
    const watch = this.watch;
    if (watch.paused || watch.inFlight > 0) return;
    const running = await this.current?.catch(() => undefined);
    const activity = running?.activity;
    if (!activity || !running.launched.isOpen()) return;
    const page = await this.currentPageOf(key);
    const after = Math.max(this.agentDoneAt, watch.gate.endedAt ?? 0) + ACTIVITY_GRACE_MS;
    const seen = await activity.since(page, after).catch(() => undefined);
    if (!seen || watch.paused || watch.inFlight > 0) return;
    if (!(await watch.pause(PAGE_INPUT_BY, false, { idleMs: this.host.idleMs ?? DEFAULT_IDLE_MS }))) return;
    const since = watch.gate.paused?.since;
    if (since === undefined) return;
    watch.gate.notePageInput(seen.count, seen.at);
    void handBackWhenIdle(watch, since, () => activity.since(page, 0));
  }

  /**
   * Wraps the credential methods of the session's current page for an action on it, so a passkey
   * prompt the action starts is seen (`passkey.ts`). Not for a call that only reads, or one that
   * leaves the page (the next document starts unwrapped). Returns what ends the action, or
   * undefined when nothing was wrapped.
   */
  private async watchVaultClick(key: string): Promise<{ close(): void } | undefined> {
    const identity = this.host.identity;
    const page = await this.currentPageOf(key);
    const running = await this.current?.catch(() => undefined);
    if (
      !identity ||
      !page ||
      this.dialogIn(page) ||
      passkeyUnavailable(running?.authenticators, this.host.policy, running?.launched.engine)
    )
      return undefined;
    const stamp = indexStamp(identity.id, identity.env);
    if (this.vaultClickCache?.stamp !== stamp) {
      const options = { env: identity.env, ...(this.host.vaultStore ? { store: this.host.vaultStore } : {}) };
      const sites: { site: VaultSite; rps: string[] }[] = [];
      for (const site of (await vaultList(identity.id, options)).sites) {
        if (!site.stored || !site.passkeys) continue;
        const credential = await readCredential(identity.id, site.site, options);
        sites.push({ site, rps: (credential.passkeys ?? []).filter((p) => !p.revoked).map((p) => p.rpId) });
      }
      this.vaultClickCache = { stamp, sites };
    }
    const rps = new Map<string, Set<string>>();
    const origins = new Set<string>();
    for (const { site, rps: siteRps } of this.vaultClickCache.sites) {
      if (!allowedFor(site, this.host.policy)(page.url())) continue;
      for (const frame of page.frames()) {
        if (!allowedFor(site, this.host.policy)(frame.url())) continue;
        const host = new URL(frame.url()).hostname;
        for (const rpId of siteRps) {
          if (!rpIdCovers(rpId, host)) continue;
          const frameRps = rps.get(new URL(frame.url()).origin) ?? new Set<string>();
          frameRps.add(rpId);
          rps.set(new URL(frame.url()).origin, frameRps);
          for (const origin of site.origins) origins.add(origin);
        }
      }
    }
    if (!rps.size) return undefined;
    const entry = await this.vaultClickProbes.replace(page, key, stamp, () => {
      const current = { page, rps, origins, probe: undefined as unknown as PasskeyProbe, dispose: async () => {} };
      current.probe = createPasskeyProbe(
        (report) => {
          if (report.op === "get" && report.phase === "start" && report.cancelledByVaultClick)
            this.noteVaultClick(key, page, current.origins);
        },
        3000,
        undefined,
        (frame) => {
          try {
            return [...(current.rps.get(new URL(frame.url()).origin) ?? [])];
          } catch {
            return [];
          }
        },
        true,
      );
      current.dispose = async () => {
        await current.probe.disableCancellation(page);
        await current.probe.dispose(page);
      };
      return current;
    });
    entry.rps = rps;
    entry.origins = origins;
    const disarm = await entry.probe.arm(page, (frame) => {
      try {
        return rps.has(new URL(frame.url()).origin);
      } catch {
        return false;
      }
    });
    return { close: disarm };
  }

  private noteVaultClick(key: string, page: Page, origins: Set<string>): void {
    this.vaultClickNotes.get(key)?.clear();
    const allowed = new Set(origins);
    const clear = () => {
      page.off("framenavigated", navigated);
      page.off("close", clear);
      if (this.vaultClickNotes.get(key)?.clear === clear) this.vaultClickNotes.delete(key);
    };
    const navigated = (frame: Frame) => {
      if (frame === page.mainFrame() && !allowed.has(originOf(page.url()) ?? "")) clear();
    };
    if (!allowed.has(originOf(page.url()) ?? "")) return;
    this.vaultClickNotes.set(key, { page, origins: allowed, clear });
    page.on("framenavigated", navigated);
    page.once("close", clear);
  }

  private async armPasskeys(name: string, key: string): Promise<(() => void) | string | undefined> {
    if (this.readsOnly(name) || NO_PASSKEY_ARM.has(name)) return undefined;
    // Each wait is named in the call's pending part: a call the watchdog answers says which one held it.
    this.pending(`${PASSKEY_WATCH}: waiting for the browser to start`);
    const running = await this.current?.catch(() => undefined);
    if (!running?.passkeyProbe || !running.launched.isOpen()) return undefined;
    this.pending(`${PASSKEY_WATCH}: finding the call's tab`);
    const page = await this.currentPageOf(key);
    // Behind an open dialog the page runs no script: wrapping would wait until it is answered.
    if (!page || this.dialogIn(page)) return undefined;
    // This call's own state: a step can come from the context of another call that shares the arming.
    const call = calls.getStore();
    try {
      return await running.passkeyProbe.arm(page, undefined, {
        onStep: (step) => {
          if (call) call.part = `${PASSKEY_WATCH}: ${ARM_STEPS[step]}`;
        },
      });
    } catch (error) {
      // The action would run unwatched: it does not run.
      if (error instanceof PasskeyArmTimeout)
        return `${name} was not run: turno could not set its passkey watch on the page within ${Math.round(error.ms / 1000)} s, as the page did not answer${error.step ? ` (${ARM_STEPS[error.step]})` : ""}. Nothing was done. Look at the page with browser_snapshot, then call it again.`;
      return undefined;
    }
  }

  /** Runs a stock tool's backend call under the call's mark when the call acts (`stockAction`). */
  private marked<T>(name: string, args: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
    return startsAction(name, args) ? stockAction.run(true, run) : run();
  }

  /** False for a tool that only reads or waits, or a person's step: what the page does meanwhile is not the agent's. */
  private acts(name: string): boolean {
    return !this.readsOnly(name) && this.host.stockTypes.get(name) !== "assertion" && name !== HUMAN_STEP_TOOL;
  }

  /** True for a call that changes nothing on the page (a snapshot, the tab list, `browser_extract`). */
  private readsOnly(name: string): boolean {
    return (this.host.stockTypes.get(name) ?? this.host.turno.get(name)?.schema.type) === "readOnly";
  }

  /**
   * The open browser's tabs for `tabs <id>`, in `browser_tabs` order, without starting anything:
   * empty while no browser is open. In attach mode, only the agent's own tabs. A title that does
   * not come within a second (a dialog holds the page's scripts) is left empty.
   */
  async tabRows(now = Date.now()): Promise<TabRow[]> {
    const running = await this.current?.catch(() => undefined);
    if (!running || !running.launched.isOpen()) return [];
    const { governor, sharing } = running;
    const tabs = backendContext(running.backend)?.tabs() ?? [];
    const rows = tabs.map(async (tab, index): Promise<TabRow | undefined> => {
      const page = tab.page;
      if (page.isClosed() || (running.launched.userBrowser && !governor.governs(page))) return undefined;
      const parked = governor.parkedUrl(page);
      const info = sharing?.tabInfo(page);
      // The same URL mask as every other output: the URL first, so the title hides what it held.
      const url = this.host.redactor.text(parked ?? page.url());
      return {
        index,
        url,
        title: this.host.redactor.text(tab.modalStates().length ? "" : await titleWithin(page, 1000)),
        parked: parked !== undefined,
        session: info?.session ?? null,
        held: info?.held ?? false,
        idleMs: info?.usedAt == null ? null : Math.max(0, now - info.usedAt),
      };
    });
    return (await Promise.all(rows)).filter((r): r is TabRow => r !== undefined);
  }

  /** The tab a session's backend calls current now, without starting anything. */
  private async currentPageOf(key: string): Promise<Page | undefined> {
    const running = await this.current?.catch(() => undefined);
    if (!running || !running.launched.isOpen()) return undefined;
    if (!running.sharing) {
      // Attach mode: a tab of the person's that the agent has not selected is no tab of its own.
      if (running.launched.userBrowser && unchosenUserTab(running.backend, running.governor, this.chosenUserTabs))
        return undefined;
      return backendContext(running.backend)?.currentTab()?.page;
    }
    const view = await running.sharing.view(key).catch(() => undefined);
    const page = view ? running.sharing.tabView(view).current() : undefined;
    // A new session's backend calls current a tab another session works in: not its tab yet.
    return page && running.sharing.othersPage(key, page) ? undefined : page;
  }

  private async callAny(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    session?: string,
    sample?: Sampler,
    progress?: Progress,
  ): Promise<ToolResult> {
    if (name !== "browser_login") return await this.callTurno(name, args, signal, session, sample, progress);
    this.signIns++;
    return await this.callTurno(name, args, signal, session, sample, progress).finally(() => {
      this.signIns--;
    });
  }

  private async callTurno(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    session?: string,
    sample?: Sampler,
    progress?: Progress,
  ): Promise<ToolResult> {
    this.waitNote = progress && ((message) => progress(0, message));
    const tool = this.host.turno.get(name);
    if (!tool) return await this.callStock(name, args, signal, {}, session);
    // As browser_evaluate's (`callStock`): the agent's source runs under the pace's tag.
    if (name === "browser_evaluate_page" && typeof args.function === "string")
      if ((await this.browser().catch(() => undefined))?.pace?.on)
        args = { ...args, function: tagSource(args.function) };
    const json = !!(args._meta as { json?: boolean } | undefined)?.json;
    // A batch is refused up front when one of its steps would be, before the browser launches.
    const steps =
      name === "browser_batch" && Array.isArray(args.actions)
        ? (args.actions as { tool?: unknown; arguments?: unknown }[])
        : [];
    // A step's arguments are in `arguments`, as the batch schema names them (batch.ts).
    for (const step of [{ tool: name, arguments: {} }, ...steps]) {
      if (typeof step?.tool !== "string") continue;
      const stepArgs =
        typeof step.arguments === "object" && step.arguments !== null && !Array.isArray(step.arguments)
          ? (step.arguments as Record<string, unknown>)
          : {};
      const refusal =
        this.host.engine.refuse?.(step.tool, this.host.identity) ?? this.refusePolicy(step.tool, stepArgs);
      if (refusal) return errorResult(refusal, json);
    }
    const parsed = parseArguments(tool, args);
    if ("error" in parsed) return errorResult(parsed.error, json);
    const clientInfo = this.info();
    let browserContext: LaunchedBrowser["context"] | undefined;
    let stock: StockAccess | undefined;
    // What the tool's stock steps report once, for its result.
    const reports = new StepReports();
    const reportOptions = () => {
      let current: string | undefined;
      try {
        current = stock?.currentPage()?.url();
      } catch {
        // A pinned page that went away: no current tab to name.
      }
      return { json, mask: (text: string) => this.host.redactor.text(text), current };
    };
    let endCall: (() => void) | undefined;
    let shared: { sharing: TabSharing; view: SessionView; key: string; call: number } | undefined;
    let recording: Recording | undefined;
    let engine: string | undefined;
    let input: HumanInput | undefined;
    let human: ((params: Record<string, unknown>) => Promise<ToolResult>) | undefined;
    let capture: CaptureAccess | undefined;
    let save: SaveAccess | undefined;
    let rewrite: RewriteAccess | undefined;
    let devtools: (() => string | undefined) | undefined;
    let authenticators: VaultAuthenticators | undefined;
    let runningNow: Running | undefined;
    let unchosenNow: (() => { page: Page; index: number } | undefined) | undefined;
    // The session's view, for a script tool's checks on its current page (`refuseScript`).
    let scriptView: SessionView | undefined;
    if (tool.browser !== false) {
      const running = await this.browser(name === "browser_login");
      // Attach mode: a turno tool acts on the current page (browser_login fills it, a captcha is
      // solved in it), so it too waits until the agent selects a person's tab it works in.
      const unchosen = running.launched.userBrowser
        ? refuseUnchosenUserTab(name, running.backend, running.governor, this.chosenUserTabs)
        : undefined;
      if (unchosen) return errorResult(unchosen, json);
      devtools = () => devtoolsNow(running);
      authenticators = running.authenticators;
      runningNow = running;
      engine = running.launched.engine;
      input = running.input;
      endCall = running.idle?.begin();
      browserContext = running.launched.context;
      let view: SessionView = { backend: running.backend, config: running.config };
      if (running.sharing) {
        // The tool works in the session's own tab, locked like a stock call's.
        const key = session ?? DIRECT_SESSION;
        const call = running.sharing.locks.begin(key, name);
        try {
          view = await running.sharing.view(key);
          // Its first effect when the session has no tab yet: one opens.
          const refused = await running.sharing.before(
            key,
            call,
            name,
            {},
            view,
            signal,
            () => shotsTaken(running),
            () => refuseEnded(name, args, false),
          );
          if (refused) {
            running.sharing.locks.end(key, call);
            endCall?.();
            return errorResult(refused, json);
          }
        } catch (error) {
          running.sharing.locks.end(key, call);
          endCall?.();
          throw error;
        }
        shared = { sharing: running.sharing, view, key, call };
      }
      pageReady();
      const { backend, governor } = running;
      scriptView = view;
      const unchosenTab = () => unchosenUserTab(backend, governor, this.chosenUserTabs);
      if (running.launched.userBrowser) unchosenNow = unchosenTab;
      stock = this.stockAccess(
        view,
        signal,
        session,
        unchosenNow ? () => unchosenTab() !== undefined : undefined,
        shared?.call,
        reports,
        name === "browser_login",
      );
      recording = running.recording;
      if (name === CAPTURE_TOOL) {
        const key = session ?? DIRECT_SESSION;
        const { sharing, launched } = running;
        const off = launched.engine !== "chrome" || launched.userBrowser || this.host.policy;
        const refused = off ? "browser_capture runs on chrome without attach mode or a policy, for now" : undefined;
        // Only a tab the session holds or last worked in: a tab nobody holds is nobody's.
        const owns = (page: Page) => !sharing || sharing.tabInfo(page).session === key;
        const own = launched.context;
        const refresh = () => this.refreshStorage(own, stock?.currentPage());
        const redact = (text: string) => this.host.redactor.text(redactNetworkText(text));
        const { relativeTo, roots } = this.writtenFiles(args);
        const save = async (filename: string, text: string) => {
          const files = backendContext(running.backend);
          if (!files) throw new Error("browser_capture: the browser has no workspace to save the file in");
          await checkWrite(resolve(relativeTo, filename), [workspaceRoot(this.info().cwd), ...roots]);
          const file = await files.workspaceFile(filename, relativeTo);
          await mkdir(dirname(file), { recursive: true });
          await writeNoFollow(file, redact(text)); // the request line too: a file skips the result's redaction
          return relative(relativeTo, file);
        };
        const signIn = (page: Page) => this.host.guard.heldOnce(page);
        const access = { captures: this.captures, key, context: own, owns, refresh, redact, save, signIn };
        capture = { ...access, ...(refused ? { refused } : {}) };
      }
      if (name === SAVE_TOOL) {
        const [context, access] = [running.launched.context, stock];
        save = {
          // The host's redactor, with an identity or without: what masks every result.
          redact: (text) => this.host.redactor.text(text),
          refresh: async () => void (await this.refreshStorage(context, access.currentPage())),
          pdf: this.host.config.capabilities?.includes("pdf") === true,
          roots: [this.info().cwd, ...this.writtenFiles({}).roots],
        };
      }
      if (name === REWRITE_TOOL) {
        const [key, { launched, backend, sharing }] = [session ?? DIRECT_SESSION, running];
        const rules = this.rewrites.get(key) ?? new Map<string, RewriteHandler>();
        this.rewrites.set(key, rules);
        const refused =
          launched.engine !== "chrome" || launched.userBrowser ? "Chrome only, not in attach mode" : undefined;
        rewrite = {
          ...(refused ? { refused } : {}),
          context: launched.context,
          rules,
          fallsThrough: (handler, request) => {
            const entry = backendContext(backend)
              ?.routes()
              .find((r) => r.handler === handler);
            if (!entry) return false;
            if (entry.resourceType && entry.resourceType !== request.resourceType()) return true;
            return (
              !entry.abort && entry.status === undefined && entry.body === undefined && entry.bodyFile === undefined
            );
          },
          carries: (text) => this.host.redactor.covers(text),
          owns: (page) => !sharing || (!!page && sharing.tabInfo(page).session === key),
          admit: (pattern) =>
            this.host.guard
              .settled()
              .then(() =>
                this.noteAgentCode("browser_route", { pattern, body: REWRITE_TOOL, tool: REWRITE_TOOL }, key, backend),
              ),
          added: async () => void (running.guard || (await running.pace?.install())),
          charge: async (request, to, go) => await running.pace?.charge(request, to, go),
        };
      }
      if (name === HUMAN_STEP_TOOL) {
        const access = stock;
        human = (params) => this.requestHuman(running, access, params, json, session, signal, progress);
      }
    }
    const recorder = this.recorderFor(session);
    const secretHook = this.secretHook(recording);
    const script: ScriptScope = { calls: [] };
    try {
      const scriptRefused = scriptView ? await this.refuseScript(name, scriptView.backend, script, signal) : undefined;
      if (scriptRefused) return errorResult(scriptRefused, json);
      // The last step's screenshot is on disk before this call touches a page, unless it only
      // reads (`settledFor`) and its engine reads without page events (`engineMoves`). Timed as observe.
      if (recording) {
        this.pending(SHOTS_BEFORE);
        try {
          await timed("observe", () => recording.settledFor(name, args, engineMoves(engine, name, args)));
        } finally {
          this.pending();
        }
      }
      await recording?.beforeCall();
      const context: Parameters<TurnoTool["handle"]>[0] = {
        config: this.host.config,
        clientInfo,
        ...(browserContext ? { browserContext } : {}),
        ...(stock ? { stock } : {}),
        ...(signal ? { signal } : {}),
        ...(session ? { session } : {}),
        ...(recorder ? { recorder } : {}),
        ...(this.host.identity
          ? {
              typeSecret: async (page: Page | undefined, type: () => Promise<ToolResult>) => {
                if (!page) return errorResult("there is no page to type the value into", json);
                // Pinned first: the value goes into this page, the one held, or nowhere.
                const pin = pinPage(page, "the step");
                try {
                  // Held whether or not anything records: a script tool is refused there as on a
                  // page browser_login filled.
                  this.host.guard.mark(page);
                  await secretHook?.(page);
                  return await pinned.run(pin, type);
                } finally {
                  pin.release();
                }
              },
            }
          : {}),
        ...(sample ? { sample } : {}),
        ...(engine ? { engine } : {}),
        ...(this.host.providers ? { providers: this.host.providers } : {}),
        ...(this.host.actFallback ? { actFallback: this.host.actFallback } : {}),
        ...(human ? { human } : {}),
        ...(capture ? { capture } : {}),
        ...(save ? { save } : {}),
        ...(rewrite ? { rewrite } : {}),
        ...(this.host.identity
          ? {
              vault: {
                identity: this.host.identity,
                redactor: this.host.redactor,
                guard: this.host.guard,
                refuseFill: (page: Page) =>
                  this.host.agentCode.refusal(page, "browser_login", session ?? DIRECT_SESSION),
                fillStarts: () => this.host.agentCode.fillStarts(),
                ...(this.signInGate ? { signInUrl: (site: VaultSite) => signInUrlOf(this.host.identity!, site) } : {}),
                ...(this.host.vaultStore ? { store: this.host.vaultStore } : {}),
                ...(secretHook ? { beforeFill: (page: Page) => secretHook(page) } : {}),
                ...(input ? { input } : {}),
                ...(this.host.captchaClick ? { captchaClick: true } : {}),
                ...(this.host.policy ? { policy: this.host.policy } : {}),
                ...(devtools ? { devtools } : {}),
                ...(authenticators ? { authenticators } : {}),
                json,
              },
            }
          : {}),
      };
      if (
        name === "browser_record" &&
        parsed.params.action === "stop" &&
        this.host.identity &&
        verifyFlowsEnabled(this.host.identity.env)
      ) {
        const extractor = this.host.turno.get("browser_extract");
        const extract: VerifyExtraction | undefined = extractor
          ? (page, input, signal) => this.verifyExtraction(extractor, context, page, input, signal)
          : undefined;
        context.verifyFlow = (flow, entries) => this.verifyRecording(flow, entries, signal, extract);
      }
      const pin = script.pin;
      // The page the script runs on: the pinned one, or the current tab.
      const scriptPage = () => pin?.page ?? stock?.currentPage();
      // A script tool of turno's own runs outside beforeStock: the read before it, the same.
      if (SCRIPT_TOOLS.has(name)) {
        const page = scriptPage();
        this.pending(FIELDS_BEFORE);
        if (page) await this.readFields(page, true);
        this.pending();
      }
      const scope =
        name === "browser_evaluate_page" && browserContext
          ? new ScriptStart(browserContext, scriptPage(), this.scriptGroup, calls.getStore()?.started)
          : undefined;
      let result: ToolResult;
      // The watcher stops on every way out, a throw before the call's promise exists included.
      try {
        await scope?.writes?.ready();
        const readProbe =
          (name === "browser_read" || name === "browser_extract") &&
          stock &&
          this.host.identity &&
          verifyFlowsEnabled(this.host.identity.env)
            ? await recorder?.capture(name, parsed.params, stock.currentPage(), undefined, true).catch(() => undefined)
            : undefined;
        // The call's mark, as for a stock action (`stockAction`): nothing awaited between it and the tool.
        const over = refuseEnded(name, args, true);
        if (over) return errorResult(over, json);
        if (SCRIPT_TOOLS.has(name)) this.scriptStarted();
        // A sign-in from the vault: the notch says so on each of its steps, until it ends.
        const signer =
          this.showsNotch && name === "browser_login"
            ? (await this.current?.catch(() => undefined))?.cursor
            : undefined;
        const signing = session ?? DIRECT_SESSION;
        const passkey = (parsed.params as { method?: unknown }).method === "passkey";
        signer?.signIn(stock?.currentPage(), signing, true, this.clients.get(signing), passkey);
        let handled: ToolResult;
        try {
          handled = await (pin && scriptView
            ? onPinned(pin, scriptView.backend, () => tool.handle(context, parsed.params))
            : tool.handle(context, parsed.params));
        } finally {
          signer?.signIn(stock?.currentPage(), signing, false);
        }
        // A flow starts or ends being recorded: the notch says so at once, not at the next step.
        if (this.showsNotch && name === "browser_record") {
          const steps = this.recorders.get(signing)?.recording?.steps;
          detach(this.current?.then((running) => running?.cursor?.setRecording(signing, steps)));
        }
        result = (scriptView ? await this.withheldScript(name, scriptPage(), json) : undefined) ?? handled;
        if (!result.isError && readProbe) recorder?.commit(readProbe);
        // A script may have read or set a session cookie or storage item: its value joins the
        // redactor before the result leaves, as after a stock call.
        if (SCRIPT_TOOLS.has(name) && browserContext) {
          this.scriptReturned();
          const seen = await this.refreshStorage(browserContext, scriptPage(), scope);
          if (!seen.complete)
            result =
              (seen.held ? emptyScriptResult(name, result, json) : undefined) ??
              unreadScriptResult(
                name,
                result,
                json,
                stalledTab(seen, scriptView ? backendContext(scriptView.backend) : undefined),
                seen.opened,
              );
        }
      } finally {
        scope?.stop();
      }
      if (stock) this.watch.follow(session ?? DIRECT_SESSION, stock.currentPage());
      if (name === "browser_login") {
        if (!result.isError) {
          // The method it signed in with, as teach mode keeps it: under `auto`, a site that offers
          // passkeys by the replay would sign in with one, and a submit the agent clicked after a
          // password sign-in would then run on the signed-in page.
          const method = recordedLoginMethod(result);
          await recorder?.record("browser_login", { site: parsed.params.site, ...(method ? { method } : {}) });
          if (runningNow && engine !== "lightpanda" && engine !== "attach" && engine !== "webkit")
            await this.afterSignIn(runningNow, result);
        }
        await recording?.afterStep({ tool: name, ok: !result.isError, screenshot: false });
      }
      // What its steps reported once (the console count, new console entries) reaches the agent.
      const reported = reports.apply(result, reportOptions());
      return unchosenNow ? this.withUserTabNote(reported, unchosenNow(), json) : reported;
    } catch (error) {
      const failed = reports.apply(errorResult(String(error), json), reportOptions());
      return unchosenNow ? this.withUserTabNote(failed, unchosenNow(), json) : failed;
    } finally {
      this.endScripts(script);
      recording?.callEnded();
      if (shared) {
        shared.sharing.after(shared.key, shared.view);
        shared.sharing.locks.end(shared.key, shared.call);
      }
      endCall?.();
    }
  }

  /**
   * A stock tool through upstream's `BrowserBackend`, wrapped by the tab governor: a parked tab
   * the call is about to use loads again first, and with `backgroundThrottling` the current tab
   * comes to the front (a tab in the background would not render, and an action on it would
   * wait for its timeout).
   */
  private async callStock(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    options: {
      snapshot?: boolean;
      fromSecretStore?: boolean;
      step?: boolean;
      outerCall?: number;
      repair?: boolean;
    } = {},
    session?: string,
  ): Promise<ToolResult> {
    args = workspaceArgs(args);
    // A batch, a replay or an act run calls stock tools here (`step`): the policy checks each
    // step, and a replayed flow's URL marks go back as a call's do (an unknown one is an error).
    if (options.step)
      try {
        args = withUrlsRestored(args, this.host.redactor);
      } catch (error) {
        return errorResult((error as Error).message, !!(args._meta as { json?: boolean } | undefined)?.json);
      }
    const endPolicy = currentClock()?.start("guard");
    let refusal: string | undefined;
    try {
      refusal = this.host.engine.refuse?.(name, this.host.identity) ?? this.refusePolicy(name, args);
    } finally {
      endPolicy?.();
    }
    if (refusal) return errorResult(refusal, !!(args._meta as { json?: boolean } | undefined)?.json);
    const closed = name === "browser_close" && !options.step ? await this.closeGated() : undefined;
    if (closed) return closed;
    const running = await this.browser(options.repair === true);
    const { governor, tuning, idle, sharing, launched } = running;
    if (!sharing) pageReady();
    const json = !!(args._meta as { json?: boolean } | undefined)?.json;
    // A batch's, a flow's or a replay's navigation, browser_tabs new with a URL, and back, wait for their
    // slot before they go, as browser_navigate does; back within its document goes uncounted (`backUrl`).
    const view =
      running.pace?.on &&
      name === "browser_navigate_back" &&
      (sharing ? await sharing.view(session ?? DIRECT_SESSION) : running);
    const page = view ? backendContext(view.backend)?.currentTab()?.page : undefined;
    const back = page && (await running.pace?.backUrl(page));
    const opens = name === "browser_tabs" && args.action === "new";
    const to = (options.step && name === "browser_navigate") || opens ? args.url : back;
    if (running.pace?.on && typeof to === "string") {
      const pace = running.pace;
      const stopped = await timed("paceHold", () => pace.before(to, session ?? DIRECT_SESSION, opens));
      if (stopped) return errorResult(stopped, json);
    }
    // A step of a batch, a flow or a replay too: the agent's source runs under the pace's tag (`pace-route.ts`).
    if (running.pace?.on && name === "browser_evaluate" && typeof args.function === "string")
      args = { ...args, function: tagSource(args.function) };
    if (launched.userBrowser && name === "browser_click" && args.closePrevious === true)
      return errorResult(CLOSE_PREVIOUS_ATTACH, json);
    if (sharing) return await this.callShared(running, sharing, session ?? DIRECT_SESSION, name, args, signal, options);
    const endCall = idle?.begin();
    const { backend, config } = running;
    const script: ScriptScope = { calls: [] };
    const refused =
      (await this.refuseScript(name, backend, script, signal)) ??
      (launched.userBrowser
        ? (refuseUserTabClose(name, args, backend, governor) ??
          refuseUnchosenUserTab(name, backend, governor, this.chosenUserTabs))
        : undefined);
    if (refused) {
      this.endScripts(script);
      endCall?.();
      return errorResult(refused, json);
    }
    // The page this call acts on: its script's, or the one a replay step holds to type into.
    const pin = script.pin ?? activePin();
    const acting = () => (pin ? pin.page : backendContext(backend)?.currentTab()?.page);
    // Which pages hold a fill is current once their last navigations are checked.
    if (name === "browser_route") await this.host.guard.settled();
    const routeRefused = this.noteAgentCode(name, args, session ?? DIRECT_SESSION, backend);
    if (routeRefused) {
      this.endScripts(script);
      endCall?.();
      return errorResult(routeRefused, json);
    }
    const snapshot = config.snapshot ?? {};
    const mode = snapshot.mode;
    if (options.snapshot === false) config.snapshot = { ...snapshot, mode: "none" };
    governor.beginCall();
    // Only the downloads this call starts are reported in its result.
    running.attachTabs?.takeDownloads();
    let result: ToolResult;
    let endDevtools: (() => void) | undefined;
    try {
      await governor.quiet();
      const front = tuning.backgroundThrottling && !launched.userBrowser && name !== "browser_tabs";
      await this.shotsBefore(running, name, args, acting(), front);
      // The call's first effect: a parked tab loads again, so the field a call would type into is
      // the one it reaches.
      const over = refuseEnded(name, args, false);
      if (!over) await governor.prepare(name, args);
      // A dialog in a popup of the call's tab (or in its opener) is answered where it shows.
      const movedTo = name === "browser_handle_dialog" ? this.toDialogTab(backend) : undefined;
      // What the checks before the action read of its targets, read once for all of them.
      const reads = new TargetReads();
      const refusedField =
        over ??
        refuseDuringCeremony(running, name) ??
        (await this.refuseStartWhileHeld(running, name, (end) => (endDevtools = end))) ??
        (await timed("guard", () =>
          this.refuseSensitive(name, args, acting(), options, session ?? DIRECT_SESSION, reads, running.lastClick),
        ));
      if (typeof refusedField === "string") result = errorResult(refusedField, json);
      else {
        const pending = await this.beforeStock(running, session, name, args, acting(), refusedField, reads);
        if (front)
          await acting()
            ?.bringToFront()
            .catch(() => {});
        const page = acting();
        const key = session ?? DIRECT_SESSION;
        await running.cursor?.begin(page, key, this.clients.get(key), options.step, this.doing(name, args, page));
        const moved = pin ? pinRefusal(pin) : undefined;
        const refused =
          (pending?.refused ? errorResult(pending.refused, json) : undefined) ??
          (moved ? errorResult(moved, json) : undefined) ??
          (launched.engine === "lightpanda"
            ? undefined
            : await timed("guard", () => coveredBeforeCall(page, name, args, json, undefined, this.host.fastActions)));
        result =
          refused ??
          (await this.withCursor(running, name, page, json, () =>
            timed("action", () =>
              onPinned(pin, backend, () =>
                // Attach mode: the tab after the call may be one of the person's that `afterCall` leaves alone.
                this.backendCall(
                  options.step,
                  launched.userBrowser ? undefined : () => backendContext(backend)?.currentTab()?.page,
                  () => this.marked(name, args, () => backend.callTool(name, args, signal)),
                ),
              ),
            ),
          ));
        // Only a call that ran has a result to withhold.
        if (!refused) result = (await this.withheldScript(name, page, json)) ?? result;
        if (movedTo) result = withTrailer(result, "Tabs", movedTo, "tabs", json);
        if (launched.userBrowser) {
          // A select of one of the person's tabs makes it one the agent works in, before the check below.
          result = userTabSelected(name, args, backend, governor, result, json, this.chosenUserTabs);
          running.attachTabs?.update();
          // The popups the call opened are told apart first: those are the agent's.
          await governor.settled();
          result = withDownloads(result, running.attachTabs?.takeDownloads() ?? [], name, args, json);
        }
        const closed = await closedOwnTab(page, name, result);
        // Attach mode, decided once: is the tab now current one of the person's that the agent has
        // not selected? Then nothing reads it for the result, the cursor, the live view or a flow.
        const unchosen = launched.userBrowser ? unchosenUserTab(backend, governor, this.chosenUserTabs) : undefined;
        if (closed) result = await afterOwnClose(backend, args, unchosen !== undefined);
        const shown = unchosen ? undefined : backendContext(backend)?.currentTab()?.page;
        detach(running.cursor?.end(shown, key, result.isError === true));
        this.watch.follow(key, shown);
        if (result.isError) result = await resolveFailure(shown, name, args, result, json, this.heldModal(shown));
        // The rules go before the route guards forget them (afterStock).
        result = await this.afterRewrites(running, key, name, args, result, json);
        await timed("observe", () => this.afterStock(running, session, name, args, pending, result, shown));
        await governor.afterCall();
        if (unchosen) {
          // The note once per tab: a browser_tabs list after it does not repeat it. A step of a
          // turno tool carries it too, but that tool may leave it out of its own result: the
          // result the agent gets marks it said (`callAny`).
          const first = this.notedUserTab !== unchosen.page;
          if (!options.step) this.notedUserTab = unchosen.page;
          result = withoutUnchosenUserTab(result, first ? unchosen.index : undefined, json, this.writtenFiles(args));
        } else this.notedUserTab = undefined;
      }
    } finally {
      endDevtools?.();
      this.endScripts(script);
      running.recording?.callEnded();
      endCall?.();
      governor.endCall();
      if (options.snapshot === false) config.snapshot = { ...snapshot, ...(mode === undefined ? {} : { mode }) };
    }
    return withGovernor(result, governor, json, undefined, undefined, running.memory?.take());
  }

  private async stopSharedTrace(
    running: Running,
    backend: BrowserBackendInstance,
    args: Record<string, unknown>,
    session: string,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (!running.devtools.get("a trace")?.has(session)) return backend.callTool("browser_stop_tracing", args, signal);
    const name = backendContext(backend)?._tracing?.name;
    try {
      await Promise.allSettled(running.launched.context.pages().map((page) => this.readFields(page)));
      const result = await backend.callTool("browser_stop_tracing", args, signal).catch(() => undefined);
      if (result && !result.isError) return result;
      // The backend forgets its trace before the browser confirms the stop.
      process.stderr.write("turno-browser-mcp: retrying the trace stop on the browser context\n");
      try {
        await running.launched.context.tracing.stop();
        return { content: [{ type: "text", text: "Trace recording stopped." }] };
      } catch {
        await running.launched.close();
        throw new Error("Closed the browser because the trace stop could not be confirmed");
      }
    } finally {
      if (name) checkLiveTrace(running.traceDir, name, this.host.redactor);
    }
  }

  /**
   * A stock call with `"sharing": "tabs"`: the same steps as `callStock`, on the session's own
   * backend, after its tab is locked (`sharing.ts`). `browser_close` closes only its tabs.
   */
  private async callShared(
    running: Running,
    sharing: TabSharing,
    key: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    options: { snapshot?: boolean; fromSecretStore?: boolean; step?: boolean; outerCall?: number },
  ): Promise<ToolResult> {
    const { governor, tuning, idle } = running;
    const json = !!(args._meta as { json?: boolean } | undefined)?.json;
    // Counted first, so the session is active (and its backend kept) from the first await on.
    const call = sharing.locks.begin(key, name);
    const endCall = idle?.begin();
    governor.beginCall();
    let view: SessionView | undefined;
    let result: ToolResult;
    let restore: (() => void) | undefined;
    let endDevtools: (() => void) | undefined;
    const script: ScriptScope = { calls: [] };
    try {
      await governor.quiet();
      view = await sharing.view(key);
      const { backend, config } = view;
      const refused =
        name === "browser_close"
          ? undefined
          : // The call's first effect when its session has no tab yet: one opens.
            await sharing.before(
              key,
              options.outerCall ?? call,
              name,
              args,
              view,
              signal,
              () => shotsTaken(running),
              () => refuseEnded(name, args, false),
            );
      pageReady();
      if (refused) result = errorResult(refused, json);
      else if (name === "browser_close") {
        // The last steps' screenshots are taken before the session's tabs close.
        await this.shotsBefore(running, name, args, undefined, false);
        const over = refuseEnded(name, args, true);
        result = over ? errorResult(over, json) : await sharing.close(key);
      } else {
        // A batch step runs now: an ended session's close lets it end first (`closeEnded`).
        if (options.outerCall !== undefined) sharing.stepStarted(call);
        let why = await this.refuseScript(name, backend, script, signal);
        const from = sharing.tabView(view).current();
        if (name === "browser_click" && args.closePrevious === true && !(from && sharing.openedBySession(key, from)))
          why ??= CLOSE_PREVIOUS_SHARED;
        // The page this call acts on: its script's, or the one a replay step holds to type into.
        const pin = script.pin ?? activePin();
        // Which pages hold a fill is current once their last navigations are checked.
        if (!why && name === "browser_route") await this.host.guard.settled();
        why ??= this.noteAgentCode(name, args, key, backend);
        if (why) result = errorResult(why, json);
        else {
          const snapshot = config.snapshot ?? {};
          const mode = snapshot.mode;
          if (options.snapshot === false) {
            config.snapshot = { ...snapshot, mode: "none" };
            restore = () => {
              config.snapshot = { ...snapshot, ...(mode === undefined ? {} : { mode }) };
            };
          }
          // A dialog in a popup of the session's tab (or in its opener) is answered where it shows.
          const movedTo = name === "browser_handle_dialog" ? this.toDialogTab(backend) : undefined;
          const tabs = sharing.tabView(view);
          const acting = () => (pin ? pin.page : tabs.current());
          const front = tuning.backgroundThrottling && name !== "browser_tabs";
          await this.shotsBefore(running, name, args, acting(), front);
          const over = refuseEnded(name, args, false);
          if (!over) await governor.prepare(name, args, tabs);
          // What the checks before the action read of its targets, read once for all of them.
          const reads = new TargetReads();
          const refusedField =
            over ??
            refuseDuringCeremony(running, name) ??
            (await this.refuseStartWhileHeld(running, name, (end) => (endDevtools = end), key)) ??
            (await timed("guard", () =>
              this.refuseSensitive(name, args, acting(), options, key, reads, running.lastClick),
            ));
          if (typeof refusedField === "string") result = errorResult(refusedField, json);
          else {
            const pending = await this.beforeStock(running, key, name, args, acting(), refusedField, reads);
            if (front)
              await acting()
                ?.bringToFront()
                .catch(() => {});
            const acted = acting();
            await running.cursor?.begin(acted, key, this.clients.get(key), options.step, this.doing(name, args, acted));
            const moved = pin ? pinRefusal(pin) : undefined;
            const refused =
              (pending?.refused ? errorResult(pending.refused, json) : undefined) ??
              (moved ? errorResult(moved, json) : undefined) ??
              (running.launched.engine === "lightpanda"
                ? undefined
                : await timed("guard", () =>
                    coveredBeforeCall(acted, name, args, json, undefined, this.host.fastActions),
                  ));
            result =
              refused ??
              (await this.withCursor(running, name, acted, json, () =>
                timed("action", () =>
                  onPinned(pin, backend, () =>
                    this.backendCall(
                      options.step,
                      () => {
                        // As `currentPageOf`: a tab another session works in is not this session's.
                        const current = tabs.current();
                        return current && !sharing.othersPage(key, current) ? current : undefined;
                      },
                      () =>
                        this.marked(name, args, () =>
                          name === "browser_stop_tracing"
                            ? this.stopSharedTrace(running, backend, args, key, signal)
                            : backend.callTool(name, args, signal),
                        ),
                    ),
                  ),
                ),
              ));
            // Only a call that ran has a result to withhold.
            if (!refused) result = (await this.withheldScript(name, acted, json)) ?? result;
            if (movedTo) result = withTrailer(result, "Tabs", movedTo, "tabs", json);
            // As `currentPageOf`: after its own tab closed, the backend may point at another session's.
            const own = () => {
              const current = tabs.current();
              return current && !sharing.othersPage(key, current) ? current : undefined;
            };
            if (await closedOwnTab(acted, name, result)) result = await afterOwnClose(backend, args, !own());
            detach(running.cursor?.end(own(), key));
            this.watch.follow(key, own());
            // A failure is diagnosed on the session's own tab only (none: no diagnosis); another
            // session's could be acted on (an unstable click is retried there).
            if (result.isError) {
              const page = own();
              result = await resolveFailure(page, name, args, result, json, this.heldModal(page));
            }
            result = await this.afterRewrites(running, key, name, args, result, json);
            await timed("observe", () => this.afterStock(running, key, name, args, pending, result, own()));
            // The tab the call left current is the session's before the cap counts its tabs.
            sharing.after(key, view);
            await governor.afterCall();
          }
        }
      }
    } finally {
      endDevtools?.();
      this.endScripts(script);
      running.recording?.callEnded();
      if (view && name !== "browser_close") sharing.after(key, view);
      sharing.stepEnded(call);
      sharing.locks.end(key, call);
      endCall?.();
      governor.endCall(view ? sharing.tabView(view) : undefined);
      restore?.();
    }
    if (!view || name === "browser_close") return result;
    const tabs = sharing.tabView(view);
    const annotated = withGovernor(result, governor, json, key, tabs, running.memory?.take());
    const first = annotated.content[0];
    if (!first || first.type !== "text") return annotated;
    const text = sharing.annotate((first as { text: string }).text, key, view);
    return { ...annotated, content: [{ ...first, text }, ...annotated.content.slice(1)] };
  }

  /**
   * A stock call, with the agent cursor hidden while it takes the model's screenshot, and a line
   * on the screenshot's result when it covers fields (`capture-mask.ts`).
   */
  private async withCursor(
    running: Running,
    name: string,
    page: Page | undefined,
    json: boolean,
    call: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    if (name !== "browser_take_screenshot") return await call();
    takeCovered(page);
    const result = running.cursor ? await running.cursor.hiddenDuring(page, call) : await call();
    const kinds = takeCovered(page);
    if (!kinds || result.isError) return result;
    const line = coveredLine(kinds);
    return withNote(result, `### Note\n${line}`, json, "covered", line);
  }

  /**
   * Before a stock call, before its checks read the page: waits for the last steps' screenshots,
   * taken after their calls returned (`Recording.settledFor`), so the checks, what they classify
   * and the action all see the page as it is after the wait. A call that only reads goes on,
   * unless what the host does around it changes what a page shows: it opens a tab (`page` is
   * undefined), loads a parked one or brings a tab to front (`front`) while another tab's shot is
   * taken. A read on the engine's own events (`engineMoves`) is a turno tool and waits on its own
   * path. Timed as observe: the shot's cost stays in `_meta.timing`.
   */
  private async shotsBefore(
    running: Running,
    name: string,
    args: Record<string, unknown>,
    page: Page | undefined,
    front: boolean,
  ): Promise<void> {
    const { recording, governor } = running;
    if (!recording) return;
    const moves = !page || governor.parkedUrl(page) !== undefined || (front && recording.shootingBesides(page));
    this.pending(SHOTS_BEFORE);
    try {
      await timed("observe", () => recording.settledFor(name, args, moves));
    } finally {
      this.pending();
    }
  }

  private async verifyRecording(
    flow: Flow,
    entries: readonly VerificationStep[],
    signal?: AbortSignal,
    extract?: VerifyExtraction,
  ) {
    const running = await this.current?.catch(() => undefined);
    const network = this.host.config.network;
    const mayVerify =
      running?.launched.engine === "chrome" &&
      !running.launched.userBrowser &&
      !this.host.policy?.allowedDomains &&
      !network?.allowedOrigins?.length &&
      !network?.blockedOrigins?.length &&
      !backendContext(running.backend)?.routes().length &&
      ![...this.rewrites.values()].some((rules) => rules.size > 0);
    const done = mayVerify ? running.idle?.begin() : undefined;
    try {
      return await verifySavedFlow(flow, mayVerify ? running.launched.context : undefined, entries, signal, extract);
    } finally {
      done?.();
    }
  }

  private async verifyExtraction(
    extractor: TurnoTool,
    context: Parameters<TurnoTool["handle"]>[0],
    page: Page,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<"verified" | "missing" | "unverified"> {
    const stock: StockAccess = {
      schemas: new Map(),
      formatError: String,
      currentPage: () => page,
      page: async () => ({ url: page.url(), title: await page.title() }),
      call: async (name) => {
        if (name !== "browser_snapshot" || signal.aborted) throw new Error("Verification reads snapshots only");
        return { content: [{ type: "text", text: `### Snapshot\n${await page.ariaSnapshot({ mode: "ai" })}` }] };
      },
    };
    const undo = maskSnapshots(page, (fields) => this.noteFields(page, fields));
    try {
      const result = await extractor.handle({ ...context, stock, signal }, args);
      if (!result.isError) return "verified";
      return textOf(result).includes("the model did not find it on the page") ? "missing" : "unverified";
    } finally {
      undo();
    }
  }

  /**
   * Before a stock call: the flow step it may become (`recorder.ts`), and a trace stopped and
   * saved before a value goes into a secret field, as before a vault fill (`recordings.ts`).
   */
  private async beforeStock(
    running: Running,
    session: string | undefined,
    name: string,
    args: Record<string, unknown>,
    page: Page | undefined,
    codes: CodeWrite[] | undefined,
    reads: TargetReads,
  ): Promise<PendingStep | undefined> {
    const { recording } = running;
    // The agent's own trace or video and turno's trace use the same Playwright tracer.
    const starts = DEVTOOLS_START.get(name);
    if (starts) await recording?.yieldToDevtools(starts);
    await recording?.beforeCall();
    // The values the fields hold now are known first: while a trace records, a value the person
    // typed since the last call, before it is traced; and before a script or the console, which
    // may return a field's value as the page opens a dialog that skips the read after the call.
    // A batch step comes here too.
    if (page && (recording || SCRIPT_TOOLS.has(name) || name === "browser_console_messages")) {
      this.pending(FIELDS_BEFORE);
      await this.readFields(page, true);
      this.pending();
    }
    // The page may consume a code before a snapshot or a later read can see it.
    for (const { masked } of codes ?? []) this.host.redactor.addField(masked, SENSITIVE_MARK, FIELD_CODE_MS);
    const recorder = this.recorderFor(session);
    // A recorded flow keeps a URL's credentials masked, as the agent read them: not on disk.
    const pending =
      recorder?.active && !codes
        ? await recorder
            .capture(name, withUrlsMasked(args, this.host.redactor), page, reads, calls.getStore()?.tool === name)
            .catch(() => undefined)
        : undefined;
    const secretHook = this.secretHook(recording);
    if (secretHook && page && (name === "browser_type" || name === "browser_fill_form")) {
      const vault = await recorder?.vaultValues();
      const secrets = await secretValues(page, name, args, vault && ((v) => vault.holds(v)), reads);
      if (secrets.length) {
        for (const v of secrets)
          if (!codes?.some((code) => code.value === v)) this.host.redactor.add(v, "sensitive value");
        if (!codes) await secretHook(page);
      }
    }
    if (codes) await secretHook?.(page);
    return pending;
  }

  /**
   * What runs before a secret goes into a page (a vault fill, a password typed, a sensitive
   * parameter of a replay), when something could show it: the page is held by the vault guard,
   * the live view stops showing it, and a recording saves its trace. Undefined when neither a
   * recording nor the live view is on.
   */
  private secretHook(recording: Recording | undefined): ((page: Page | undefined) => Promise<void>) | undefined {
    const live = this.host.live;
    if (!recording && !live) return undefined;
    return async (page) => {
      if (page) {
        this.host.guard.mark(page);
        live?.hide(page);
      }
      await recording?.pauseForSecret(page);
    };
  }

  /** browser_route_list's result with the session's rewrite rules. */
  private async afterRewrites(
    running: Running,
    key: string,
    name: string,
    args: Record<string, unknown>,
    result: ToolResult,
    json: boolean,
  ): Promise<ToolResult> {
    const rules = this.rewrites.get(key) ?? new Map<string, RewriteHandler>();
    if (result.isError) return result;
    if (name === "browser_route_list" && rules.size) {
      const lines = [...rules.values()].map((r) => r.line?.() ?? "");
      return withRewrites(result, json, "rewrites", lines, ["Rewrites (browser_route_rewrite):", ...lines].join("\n"));
    }
    if (name !== "browser_unroute") return result;
    let removed = 0;
    for (const [pattern, rule] of rules)
      if ((args.pattern ?? pattern) === pattern && rules.delete(pattern) && ++removed)
        await running.launched.context.unroute(pattern, rule).catch(() => {});
    return withRewrites(
      result,
      json,
      "rewritesRemoved",
      removed,
      `Removed ${removed} rule(s) of browser_route_rewrite`,
    );
  }

  /** After a stock call: keep the flow step when it worked, and the recording's screenshot. */
  private async afterStock(
    running: Running,
    session: string | undefined,
    name: string,
    args: Record<string, unknown>,
    pending: PendingStep | undefined,
    result: ToolResult,
    page: Page | undefined,
  ): Promise<void> {
    capOutputFolders(this.writtenFiles(args).roots);
    if (pending && !result.isError) this.recorderFor(session)?.commit(pending);
    if (name === "browser_unroute" && !result.isError)
      this.host.agentCode.routeRemoved(session ?? DIRECT_SESSION, args.pattern);
    const starts = DEVTOOLS_START.get(name);
    const stops = DEVTOOLS_STOP.get(name);
    const owner = running.sharing ? (session ?? DIRECT_SESSION) : DIRECT_SESSION;
    if (starts && !result.isError) {
      const owners = running.devtools.get(starts) ?? new Set<string>();
      owners.add(owner);
      running.devtools.set(starts, owners);
    }
    if (starts && result.isError && !running.devtools.has(starts)) running.recording?.devtoolsDone(starts);
    if (stops && !result.isError) releaseRecording(running, stops, owner);
    const type = this.host.stockTypes.get(name);
    if (running.recording && type !== "readOnly" && type !== "assertion") {
      const shot = !changesNothing(name, args);
      // Behind an open dialog the page paints nothing: the screenshot would wait out its 5 s.
      const held = shot && page !== undefined && this.dialogIn(page) !== undefined;
      await running.recording.afterStep({
        tool: name,
        element: args.element ?? args.startElement,
        ok: !result.isError,
        ...(page ? { page } : {}),
        screenshot: shot && !held,
        ...(held ? { note: DIALOG_NOTE } : {}),
      });
    }
  }

  /**
   * Passkey prompts of this browser's pages (`passkey.ts`): a modal one hands the browser to the
   * person until it settles, when they can see Chrome's own window (headed, or attach mode, where
   * only the agent's tabs count). The probe goes in only when someone can see the browser, the rule
   * of the agent cursor's `auto`: a headless Chrome with no live view could hand no step to anyone,
   * so its pages are never wrapped. Otherwise a page is wrapped only while the agent acts on it
   * (`armPasskeys`). With the live view on, a headless Chrome still cannot show Chrome's
   * passkey window (the view shows only the page), so it tells the agent. Read mode and Camoufox are
   * left out: Lightpanda has no WebAuthn, and the probe is checked on Chrome only. A tab where
   * `browser_login` gave the vault's passkey to Chrome's virtual authenticator is the vault's
   * while it lasts, not the person's (`authenticators`).
   */
  private watchPasskeys(
    launched: LaunchedBrowser,
    governor: TabGovernor,
    locale: UiLocale,
    authenticators: VaultAuthenticators | undefined,
  ): { watch: PasskeyWatch; probe: PasskeyProbe } | undefined {
    if (launched.engine === "lightpanda" || launched.engine === "camoufox" || launched.engine === "webkit")
      return undefined;
    const headless = this.host.config.browser?.launchOptions?.headless === true && !launched.userBrowser;
    if (!resolveCursor("auto", { headless, live: this.host.live !== undefined, engine: launched.engine }))
      return undefined;
    const agents = (page: Page) => !launched.userBrowser || governor.governs(page);
    const strings = uiStrings(locale).passkey;
    const probe = createPasskeyProbe((report, page, frame) => {
      if (agents(page)) passkeys.report(report, page, frame);
    });
    const passkeys = new PasskeyWatch({
      pending: probe.pending,
      ...(authenticators ? { held: (page: Page) => authenticators.holds(page) } : {}),
      // Its step waits in pieces like browser_request_human's, and `continue` reaches it.
      opened: (done) => {
        this.steps.open(
          { by: "a passkey prompt", instruction: strings.instruction, timeoutMs: DEFAULT_STEP_TIMEOUT_MS },
          done.then(() => passkeyStepResult),
        );
      },
      unseen: () => (headless ? passkeyUnseenReason(this.host.identity?.id) : undefined),
      paused: () => this.watch.gate.paused !== undefined,
      handoff: async (page, settle) => {
        this.notify(strings.title.toLowerCase(), `${hostOf(page.url())}: ${strings.instruction}`);
        return await runStep(
          {
            instruction: strings.instruction,
            urlChanges: false,
            done: true,
            timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
            requireHumanClick: false,
          },
          {
            page,
            watch: this.watch,
            guard: this.host.guard,
            by: "a passkey prompt",
            cue: "passkey",
            settle,
            changes: this.host.changeWaits,
            locale,
            banner: { title: strings.title, hint: strings.hint },
            window: !headless && !launched.userBrowser,
            json: false,
            currentPage: () => (page.isClosed() ? undefined : page),
          },
        );
      },
    });
    return { watch: passkeys, probe };
  }

  /**
   * A person step on the session's current tab (`human-step.ts`). The person must be able to see
   * the browser: a Chrome window (headed, or attach mode), or the live view open on a headless one.
   */
  private async requestHuman(
    running: Running,
    stock: StockAccess,
    raw: Record<string, unknown>,
    json: boolean,
    session: string | undefined,
    signal: AbortSignal | undefined,
    progress: Progress | undefined,
  ): Promise<ToolResult> {
    const parsed = parseStepCall(raw);
    if ("error" in parsed) return errorResult(parsed.error, json);
    // A cancelled call (the agent stopped) ends the step: nobody is left to wait for it.
    const wait = async (step: OpenStep<StepResultOf>) => {
      const waited = await this.steps.wait(step, parsed.waitMs, {
        cancelOnAbort: true,
        ...(signal ? { signal } : {}),
        ...(progress ? { progress: stepProgress(progress) } : {}),
      });
      return waited.kind === "ended" ? waited.result(json) : stillWaitingResult(step, waited.elapsedMs, json);
    };
    if (parsed.kind === "continue") {
      const step = this.steps.find(parsed.step);
      if (!step)
        return errorResult(
          parsed.step === true
            ? "no person step is open (a call already returned how the last one ended)"
            : `no person step ${parsed.step} is open (it may have ended, and a call returned how)`,
          json,
        );
      return await wait(step);
    }
    const busy = this.steps.running;
    if (busy) return errorResult(stepBusyMessage(busy, Date.now() - busy.began), json);
    const { params } = parsed;
    const page = stock.currentPage();
    if (!page) return errorResult("no page is open; navigate to the page of the step first", json);
    const { launched } = running;
    const headless = this.host.config.browser?.launchOptions?.headless === true && !launched.userBrowser;
    const unseen = headless ? unseenReason(this.host.live, this.host.identity?.id) : undefined;
    // The click the person makes for a purchase, a message, a post or a deletion: the banner
    // says what it does, whatever words the agent chose.
    const click =
      params.requireHumanClick && params.target
        ? await this.lastClickOf(page, params.target, new TargetReads()).catch(() => undefined)
        : undefined;
    const said = uiStrings(running.locale).lastClick;
    // From these checks to `steps.open` below nothing awaits: a route asked for meanwhile sees the
    // step open (`noteAgentCode`), or the step sees the route; browser_run_code_unsafe waits
    // behind an open step.
    const baseURL = this.host.config.browser?.contextOptions?.baseURL;
    const routed =
      this.host.agentCode.serverCodeRefusal(HUMAN_STEP_TOOL) ??
      this.host.agentCode.bodyRouteRefusal(
        HUMAN_STEP_TOOL,
        session ?? DIRECT_SESSION,
        typeof baseURL === "string" ? baseURL : undefined,
      );
    if (routed) return errorResult(routed, json);
    const recording = refuseStepWhileRecording(devtoolsNow(running));
    if (recording) return errorResult(recording, json);
    const banner = click
      ? { title: said.title, hint: [said[click.kind], ...click.consequence.map((c) => `${c}.`), said.hint].join(" ") }
      : undefined;
    if (!unseen) this.notify(click ? said.title.toLowerCase() : "your turn", params.instruction);
    const hold: { step?: OpenStep<StepResultOf>; since?: number; released: boolean } = { released: false };
    // The step runs on its own: a call that stops waiting leaves it up for the next one.
    const stop = new AbortController();
    const info = {
      by: HUMAN_STEP_TOOL,
      instruction: params.instruction,
      timeoutMs: params.timeoutMs,
      relayAtMachine: false,
    };
    const env = this.host.identity?.env;
    const relay = this.host.relay && this.host.live && env && !launched.userBrowser;
    const run = runStep(params, {
      ...(banner ? { banner } : {}),
      changes: this.host.changeWaits,
      page,
      watch: this.watch,
      guard: this.host.guard,
      session: session ?? DIRECT_SESSION,
      ...(unseen ? { unseen } : {}),
      window: !headless && !launched.userBrowser,
      json,
      signal: stop.signal,
      ...(relay && env
        ? {
            relay: {
              open: (deadline, onAnswer) =>
                openConfiguredRelayTurn(env, deadline, onAnswer, (token) =>
                  this.host.redactor.add(token, "relay token"),
                ),
              atMachine: (timeoutMs) => {
                info.timeoutMs = timeoutMs;
                info.relayAtMachine = true;
              },
            },
          }
        : {}),
      currentPage: () => stock.currentPage(),
      locale: running.locale,
      cue: click ? "last-click" : this.challengeUrls.get(page) === page.url() ? "captcha" : "step",
      // Said, not refused: a script of the agent counts on this page, as browser_login reads it.
      notice: (p) => this.host.agentCode.scriptCountsOn(p),
      held: (since) => {
        if (since !== undefined) hold.since = since;
      },
      released: () => {
        hold.released = true;
      },
      dialogs: (p) => {
        const shown = this.dialogIn(p);
        return shown ? { url: shown.url(), own: shown === p, dialogs: this.openDialogs.get(shown) ?? [] } : undefined;
      },
    });
    const step = this.steps.open(info, settledStep(params, run), () => stop.abort());
    if ("busy" in step) return errorResult(stepBusyMessage(step.busy, Date.now() - step.busy.began), json);
    hold.step = step;
    this.stepHold = hold;
    return await wait(step);
  }

  /**
   * After a script tool ran, whether it failed or not: the checks of `refuseScript` again, once
   * the navigations made during the call are checked. A page that came to hold filled values
   * while the script ran (a filled document coming back, here or in a tab near it) may be the one
   * that answered it, so the result, or the error, is withheld.
   */
  private async withheldScript(name: string, page: Page | undefined, json: boolean): Promise<ToolResult | undefined> {
    const risk = await this.scriptRisk(name, page);
    if (!risk || risk === "vault-code") return undefined;
    const why: Record<Exclude<ScriptRisk, "vault-code">, string> = {
      held: "while it ran, this page came to hold values browser_login filled from the vault (a filled document came back), so its result may show them. Submit the form or navigate away before running a script here.",
      unconfirmed:
        "while it ran, this page changed document, and the new one did not answer in time to confirm it holds no values browser_login filled from the vault. Try again once the page has loaded.",
      nearby:
        "while it ran, a tab of the same site (or a page it opened) came to hold values browser_login filled from the vault, which a script here could read. Submit that form or navigate that tab away before running a script here.",
      unreadable:
        "when it ended, another tab held values browser_login filled from the vault, and turno could not read the security origin of this page or of that tab, so it cannot rule out that the script reached them. Try again once the pages have loaded.",
    };
    return errorResult(`${name} ran, but its result is withheld: ${why[risk]}`, json);
  }

  /**
   * The script tools near the vault (`SCRIPT_TOOLS`) are refused on a page browser_login filled,
   * until it shows another document, and on a page of the same origin in another tab, which could
   * reach it; `browser_run_code_unsafe` runs code in this process, which can read the secret
   * store, so it is refused for an identity that has vault credentials at all. A script tool that
   * is not refused here runs on the page it was checked on (`script.pin`), is noted in
   * `agentCode`, whatever happens to the call next, and its call goes into `script`: the caller
   * ends it (`endScripts`) once the call is over. `signal` cancelling the call answers it.
   */
  private async refuseScript(
    name: string,
    backend: BrowserBackendInstance,
    script: ScriptScope,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (!SCRIPT_TOOLS.has(name)) return undefined;
    const ctx = backendContext(backend);
    // The page decided on, pinned before the check: what it decides holds for this page only.
    const page = ctx?.currentTab()?.page;
    const pin = page ? pinPage(page, name) : undefined;
    const risk = await this.scriptRisk(name, page);
    if (!risk) {
      // Not refused: the script may run, and browser_login no longer fills what it can reach.
      // Checked and noted with no await between, so a browser_login that starts either way sees
      // the script, or the script sees it (`AgentCode.fillStarts`).
      const filling = this.host.agentCode.fillRefusal(name);
      if (filling) {
        pin?.release();
        return filling;
      }
      // A call that passed the hold before a person step opened: the step checked for this state
      // with no await before it opened, so code that could reach every page does not start under it.
      if (name === "browser_run_code_unsafe" && this.stepHolds()) {
        pin?.release();
        return `${name} is refused while a person step (${HUMAN_STEP_TOOL}) is open: code run there can reach every page, where the person may type a password. Call it again once the step has ended.`;
      }
      const run = this.host.agentCode.scriptRuns(name, page, ctx);
      script.pin = pin;
      // Ended by the caller even if the call stops before the script runs.
      const call: ScriptCall = {
        answered: () => void run.then((c) => c.answered()).catch(() => {}),
        ended: async () => await (await run).ended(),
      };
      script.calls.push(call);
      answeredCalls.getStore()?.add(call);
      signal?.addEventListener("abort", () => call.answered(), { once: true });
      await run;
      return undefined;
    }
    pin?.release();
    if (risk === "vault-code") {
      const id = this.host.identity?.id;
      return `${name} is refused for browser identity "${id}" because it has vault credentials: it runs code in the server process, which can read the secret store. Use the other browser tools, or an identity without a vault.`;
    }
    const why: Record<Exclude<ScriptRisk, "vault-code">, string> = {
      unconfirmed:
        "is refused on this page for now: it held values browser_login filled from the vault, and its document did not answer in time to confirm it is another one. Try again once the page has loaded.",
      held: "is refused on this page: it holds values browser_login filled from the vault (or a password typed while recording or with the live view on). Submit the form or navigate away first.",
      nearby:
        "is refused on this page: another tab of the same site (or a page it opened) holds values browser_login filled from the vault, and a script here could read them through it. Submit that form or navigate that tab away first.",
      unreadable:
        "is refused on this page: another tab holds values browser_login filled from the vault, and turno could not read the security origin of this page or of that tab, so it cannot rule out that a script here reaches them. Try again once the pages have loaded, or submit that form or navigate that tab away first.",
    };
    return `${name} ${why[risk]}`;
  }

  /**
   * The script call of a call that is over: its page is read again, as it may show another
   * document by now (`AgentCode.scriptRuns`), and the page is no longer pinned. browser_login
   * waits until it is noted.
   */
  private endScripts(script: ScriptScope): void {
    // Not awaited: a page a dialog stopped answers late, and the result must not wait on it.
    for (const call of script.calls.splice(0)) void call.ended().catch(() => {});
    script.pin?.release();
    script.pin = undefined;
  }

  /** What stands against running a script tool now on `page`, if anything. */
  private async scriptRisk(name: string, page: Page | undefined): Promise<ScriptRisk | undefined> {
    if (!SCRIPT_TOOLS.has(name)) return undefined;
    const identity = this.host.identity;
    if (name === "browser_run_code_unsafe" && identity && vaultHasSites(identity.id, identity.env)) return "vault-code";
    // The check of a held page's last navigation (did it load another document?) is done first.
    await this.host.guard.settled();
    if (this.host.guard.unconfirmed(page)) return "unconfirmed";
    if (this.host.guard.holds(page)) return "held";
    const nearby = await this.host.guard.holdsNearby(page);
    if (nearby === "same") return "nearby";
    if (nearby === "unreadable") return "unreadable";
    return undefined;
  }

  /**
   * A devtools start while a page is held or a person step is open (`refuseWhileHeld`), once the
   * guard's checks are current. A start that passes counts as starting from the same turn, with no
   * await since the check (`devtoolsStarting`, read by browser_login and browser_request_human),
   * until its call ends (`devtoolsStartEnded`); one that started is in `devtools` by then.
   */
  private async refuseStartWhileHeld(
    running: Running,
    name: string,
    onEnd: (cleanup: () => void) => void,
    session = DIRECT_SESSION,
  ): Promise<string | undefined> {
    const what = DEVTOOLS_START.get(name);
    if (!what && !DEVTOOLS_STOP.has(name)) return undefined;
    if (what && running.sharing) {
      const owners = running.devtools.get(what);
      if (
        (owners && !owners.has(session)) ||
        [...running.pendingDevtools].some((p) => p.name === name && p.session !== session)
      )
        return `${name} cannot start while another session is recording ${what}`;
    }
    const action = what ? "start" : "stop";
    const opposite = name.replace(`_${action}_`, what ? "_stop_" : "_start_");
    for (const pending of running.pendingDevtools) {
      if (pending.name !== opposite) continue;
      if (pending.call?.answered)
        return `${name} cannot ${action}: ${opposite} was already answered but has not returned yet. Retry once it finishes or restart the browser if it never returns.`;
      return `${name} cannot ${action} while ${opposite} is still running: retry once it finishes`;
    }

    // Track each call separately so a second start cannot clear the first one's reservation.
    const pending = { name, session, call: calls.getStore() };
    running.pendingDevtools.add(pending);
    let counted = false;
    onEnd(() => {
      running.pendingDevtools.delete(pending);
      if (what && counted) devtoolsStartEnded(running, what);
    });
    if (!what) return undefined;
    await this.host.guard.settled();
    const refused = refuseWhileHeld(name, this.host.guard, () => this.stepHolds());
    if (refused) return refused;
    running.devtoolsStarting.set(what, (running.devtoolsStarting.get(what) ?? 0) + 1);
    counted = true;
    return undefined;
  }

  /**
   * Whether a person step holds the browser now: from the moment it opens until `runStep` lets
   * the held calls resume (or the person resumes them), so a call that resumes with them is not
   * refused as if the step still ran. A step `runStep` does not run (a passkey prompt) holds
   * while it runs.
   */
  private stepHolds(): boolean {
    const running = this.steps.running;
    if (!running) return false;
    const hold = this.stepHold;
    if (!hold || hold.step !== running) return true;
    if (hold.released) return false;
    return hold.since === undefined || this.watch.gate.paused?.since === hold.since;
  }

  /**
   * Before a stock call runs: the browser context of its tab is watched (`agentCode`), and a
   * route it asks for counts from now, so a load while the call runs, or a call that fails
   * midway, is covered. A route is removed only after a `browser_unroute` that succeeded. Returns
   * why a route with a body of its own is refused where a value went in (`AgentCode.routeRefusal`).
   */
  private noteAgentCode(
    name: string,
    args: Record<string, unknown>,
    session: string,
    backend: BrowserBackendInstance,
  ): string | undefined {
    const page = backendContext(backend)?.currentTab()?.page;
    if (page) this.host.agentCode.watch(page.context());
    if (name !== "browser_route") return undefined;
    const baseURL = this.host.config.browser?.contextOptions?.baseURL;
    const now = this.host.guard.holdsAny() ? "filled" : this.stepHolds() ? "step" : undefined;
    const refused = this.host.agentCode.routeRefusal(args, now, typeof baseURL === "string" ? baseURL : undefined);
    if (refused) return refused;
    this.host.agentCode.routeAsked(session, args.pattern);
    if (ownBody(args)) this.host.agentCode.bodyRouteAsked(session, args.pattern);
    return undefined;
  }

  /**
   * browser_evaluate's result, saved to `file` (its `filename`) now that the storage read after
   * the script is done: the file gets the result through the redactor, and the result the link to
   * the file, as upstream writes them. A script that failed writes no file.
   */
  private async saveScriptResult(
    context: UpstreamContext,
    result: ToolResult,
    file: string,
    args: Record<string, unknown>,
    json: boolean,
  ): Promise<ToolResult> {
    const part = result.content[0];
    if (result.isError || part?.type !== "text") return result;
    const text = (part as { text: string }).text;
    const rel = relative(this.writtenFiles(args).relativeTo, file);
    const shown =
      context.config?.filePaths === "absolute" ? file : !rel.startsWith(".") && !rel.includes(sep) ? `./${rel}` : rel;
    const link = `- [Evaluation result](${shown})`;
    let body: string | undefined;
    let out: string;
    if (json) {
      const payload = JSON.parse(text) as Record<string, unknown>;
      body = typeof payload.result === "string" ? payload.result : undefined;
      payload.result = link;
      out = JSON.stringify(payload, null, 2);
    } else if ((args._meta as { raw?: boolean } | undefined)?.raw) {
      body = text;
      out = link;
    } else {
      const section = /^### Result\n([\s\S]*?)(?=\n### |$(?![\s\S]))/m.exec(text);
      body = section?.[1];
      out = section ? text.replace(section[0], `### Result\n${link}`) : text;
    }
    if (body === undefined)
      return errorResult(`browser_evaluate ran, but it returned no result to save to ${shown}.`, json);
    await mkdir(dirname(file), { recursive: true });
    // Without the pace's tag, as in the result (`afterPace`).
    await writeNoFollow(file, this.host.redactor.text(untag(body)));
    return { ...result, content: [{ ...part, text: out }, ...result.content.slice(1)] };
  }

  /** The files a stock call may have written (`withoutUnchosenUserTab`). */
  private writtenFiles(args: Record<string, unknown>): WrittenFiles {
    const cwd = this.info().cwd;
    const metaCwd = (args._meta as { cwd?: unknown } | undefined)?.cwd;
    const relativeTo = typeof metaCwd === "string" ? metaCwd : cwd;
    return {
      relativeTo,
      roots: outputRoots(this.host.config, cwd),
      ...(typeof args.filename === "string" ? { own: resolve(relativeTo, args.filename) } : {}),
    };
  }

  /**
   * The stock tools of this session, for a turno tool that runs them (`browser_batch`). In attach
   * mode `hidden` is true while the current tab is one of the person's that the agent has not
   * selected: the tool then sees no current page, as its stock calls there are refused.
   */
  /**
   * The stock tools a turno tool's steps call (a batch, an act or replay run, human help). With
   * `outerCall`, the steps wait for what that call waits for and nothing that began after it (the
   * closing of an ended session's tabs, which waits for the call itself).
   */
  private stockAccess(
    view: SessionView,
    signal?: AbortSignal,
    session?: string,
    hidden?: () => boolean,
    outerCall?: number,
    reports?: StepReports,
    /** The steps of a browser_login: a browser that waits for a sign-in serves them. */
    repair = false,
  ): StockAccess {
    const current = () => {
      if (hidden?.()) return undefined;
      // A pinned call (a script tool of a turno tool) acts on its page, or not at all.
      const pin = activePin();
      if (!pin) return backendContext(view.backend)?.currentTab()?.page;
      const why = pinRefusal(pin);
      if (why) throw new Error(why);
      return pin.page;
    };
    // A pinned call's refusal is said by the step itself.
    const pageOrNone = () => {
      try {
        return current();
      } catch {
        return undefined;
      }
    };
    return {
      schemas: this.host.stockSchemas,
      formatError: (error) => upstream().utils.z.prettifyError(error),
      // A batch, a replay or an act run stops at its next step once the user pauses the agent.
      call: (name, args, options) => {
        const json = !!(args._meta as { json?: boolean } | undefined)?.json;
        if (this.watch.paused)
          return Promise.resolve(
            errorResult(
              `${PAUSED_STEP}: this step and the ones after it were not run. Your next call waits until they resume.`,
              json,
            ),
          );
        // A call answered or cancelled starts no further step the agent asked for, a read included;
        // turno's own reads (a capture after a step) still run.
        const over = options.asked ? ended(calls.getStore()) : undefined;
        if (over) return Promise.resolve(errorResult(endedRefusal(name, over), json));
        // A step that answers a dialog with text it would drop fails as the call does.
        const why = name === "browser_handle_dialog" ? this.textRefusal(name, args, pageOrNone()) : undefined;
        if (why) return Promise.resolve(this.host.redactor.result(errorResult(why, json)));
        return this.callStock(
          name,
          args,
          signal,
          { ...options, step: true, repair, ...(outerCall === undefined ? {} : { outerCall }) },
          session,
        )
          .finally(async () => {
            const running = await this.current?.catch(() => undefined);
            running?.pace?.endStep(session ?? DIRECT_SESSION);
          })
          .then((result) => {
            reports?.note(result);
            return result;
          });
      },
      ended: (name) => {
        const why = ended(calls.getStore());
        return why && endedRefusal(name, why);
      },
      held: () => (this.watch.paused ? PAUSED_STEP : undefined),
      page: async () => {
        const page = current();
        if (!page) return undefined;
        // A dialog in another page of the tab's family holds this page's scripts, the one that
        // reads its title too. Upstream reports a dialog of the tab itself in the step's result.
        const held = () => {
          const shown = this.dialogIn(page);
          return shown && shown !== page
            ? { url: page.url(), title: "", heldBy: { url: shown.url(), dialogs: this.openDialogs.get(shown) ?? [] } }
            : undefined;
        };
        const now = held();
        if (now) return now;
        // One that opens while the title is read ends the read.
        const wait = this.familyDialog(page, true);
        try {
          const title = await Promise.race([page.title().catch(() => ""), wait.shown.then(() => undefined)]);
          return title === undefined ? (held() ?? { url: page.url(), title: "" }) : { url: page.url(), title };
        } finally {
          wait.stop();
        }
      },
      currentPage: current,
      // The tab's own list: `browser_network_requests` reads the same one.
      tabRequests: async () => {
        const tab = backendContext(view.backend)?.currentTab();
        return tab ? await tab.requests(false) : [];
      },
      familyDialog: (own = false) => {
        const page = current();
        return page ? this.familyDialog(page, !own) : undefined;
      },
      shownDialog: () => {
        const page = current();
        const shown = page ? this.dialogIn(page) : undefined;
        return shown
          ? { url: shown.url(), own: shown === page, dialogs: this.openDialogs.get(shown) ?? [] }
          : undefined;
      },
    };
  }

  /**
   * Attach mode: a turno tool's result once a step of it left one of the person's tabs current
   * that the agent has not selected (its own tab closed). The tool's result may leave out what the
   * step said (a replay keeps only each step's outcome), so the note is added here when it is not
   * in the result already; either way it is marked said only now, as the agent gets it.
   */
  private withUserTabNote(
    result: ToolResult,
    unchosen: { page: Page; index: number } | undefined,
    json: boolean,
  ): ToolResult {
    if (!unchosen) {
      this.notedUserTab = undefined;
      return result;
    }
    if (this.notedUserTab === unchosen.page) return result;
    this.notedUserTab = unchosen.page;
    const said = result.content.some((c) => c.type === "text" && holdsUserTabNote((c as { text: string }).text, json));
    if (said) return result;
    const note = agentTabClosedNote(unchosen.index);
    return withNote(result, `### Note\n${note}`, json, "agentTabClosed", note);
  }

  /**
   * An error that says a target is not on the page, with the elements of the page now nearest to
   * what the target named (`nearest.ts`), within `NEAREST_MS`. Any other result, a target that
   * names no text, or a page that does not answer in time comes back as it was.
   */
  private async withNearest(
    session: string | undefined,
    args: Record<string, unknown>,
    result: ToolResult,
  ): Promise<ToolResult> {
    const until = Date.now() + NEAREST_MS;
    const json = !!(args._meta as { json?: boolean } | undefined)?.json;
    const first = result.content[0];
    if (!first || first.type !== "text") return result;
    let text = (first as { text: string }).text;
    if (json) {
      try {
        const error = (JSON.parse(text) as { error?: unknown }).error;
        if (typeof error === "string") text = error;
      } catch {
        /* not JSON after all: read the text */
      }
    }
    const target = missingTarget(text);
    if (!target) return result;
    const key = session ?? DIRECT_SESSION;
    const wanted = wantedOf(target, (ref) => this.seenRefs.get(key, ref));
    if (!wanted) return result;
    // The page too comes within the time: a browser still starting, or a tab another session
    // holds, gives no list.
    const page = await within(this.currentPageOf(key), until).catch(() => undefined);
    if (!page || page === "late") return result;
    const block = nearestBlock(await nearestOnPage(page, wanted, target, until));
    if (!block) return result;
    return withTrailer(result, NEAREST_HEADING, block, "nearest", json);
  }

  /**
   * An action that stayed on the page answers with what changed since the page the session's
   * model holds (`snapshot-delta.ts`); every result keeps that page up to date.
   */
  private withChanges(
    session: string | undefined,
    name: string,
    args: Record<string, unknown>,
    result: ToolResult,
  ): ToolResult {
    const key = session ?? DIRECT_SESSION;
    const i = result.content.findIndex((part) => part.type === "text");
    if (i < 0) return result;
    const text = (result.content[i] as { text: string }).text;
    const changed = this.deltas.afterAction(key, name, text, (path) => {
      try {
        const yaml = readFileSync(isAbsolute(path) ? path : resolve(this.writtenFiles(args).relativeTo, path), "utf8");
        return this.host.redactor.text(compactSnapshot(yaml));
      } catch {
        return undefined;
      }
    });
    // browser_read of the whole compact page is the page; a part, or its text, is not.
    const whole = name !== "browser_read" || (!args.target && args.full !== true && args.text !== true);
    this.deltas.saw(key, name, changed, whole);
    if (changed === text) return result;
    const content = [...result.content];
    content[i] = { ...content[i], text: changed } as ToolResult["content"][number];
    return { ...result, content };
  }

  /**
   * mcpd said a client session ended: with `"sharing": "tabs"` its tabs are free at once. The tabs
   * it lets go of (`everyTab`: all of them, when the session had the browser to itself) go back to
   * the media features the browser was launched with, so the next session that takes one does not
   * inherit what this one emulated.
   */
  async endSession(session: string, everyTab = false): Promise<void> {
    await this.ends.run(session, (overtaken) => this.ended(session, everyTab, overtaken));
  }

  private async ended(session: string, everyTab: boolean, overtaken: () => boolean): Promise<void> {
    // A flow the session was recording and never stopped is dropped with it.
    this.recorders.get(session)?.cancel();
    this.recorders.delete(session);
    endCapture(this.captures, session);
    this.clients.delete(session);
    // Its rewrite rules end with it: on shared tabs they would go on rewriting the other sessions' requests.
    const rules = this.rewrites.get(session);
    this.rewrites.delete(session);
    for (const pattern of rules?.keys() ?? []) this.host.agentCode.routeRemoved(session, pattern);
    this.deltas.forget(session);
    this.seenRefs.forget(session);
    this.batchHints.forget(session);
    const current = this.current;
    if (!current) return;
    const running = await current.catch(() => undefined);
    if (!running) return;
    running.cursor?.forget(session);
    for (const [pattern, rule] of rules ?? []) await running.launched.context.unroute(pattern, rule).catch(() => {});
    const media = launchMedia(this.host.config.browser?.contextOptions);
    // A page a dialog holds does not answer: each tab gets 1 s, and one it misses keeps what it had.
    // The last steps' screenshots are taken before the tabs are reset or closed.
    const reset = async (pages: Page[]) => {
      await shotsTaken(running);
      await Promise.all(
        pages.map((page) =>
          settledWithin(
            page.emulateMedia(media).catch(() => {}),
            1000,
          ),
        ),
      );
    };
    // A call of the session that stopped waiting for this end works in its tabs now: they stay its own.
    if (overtaken()) return;
    if (running.sharing) await running.sharing.endSession(session, reset, () => shotsTaken(running));
    else if (everyTab) await reset(running.launched.context.pages());
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.closing.abort();
    this.runs.dispose();
    const current = this.current;
    this.current = undefined;
    this.live = undefined;
    this.launched = undefined;
    if (current) await current.then(({ backend }) => backend.dispose()).catch(() => {});
    // The flows and the action cache written after the last results land before the server ends.
    await writesSettled();
  }
}

/**
 * Attach mode: `browser_tabs` close on a tab the agent did not open (one of the user's) is
 * refused, so the agent never closes a page of the person's, by index or as its current tab.
 */
function refuseUserTabClose(
  name: string,
  args: Record<string, unknown>,
  backend: BrowserBackendInstance,
  governor: TabGovernor,
): string | undefined {
  if (name !== "browser_tabs" || args.action !== "close") return undefined;
  const context = backendContext(backend);
  const page = typeof args.index === "number" ? context?.tabs()[args.index]?.page : context?.currentTab()?.page;
  if (!page || governor.governs(page)) return undefined;
  const which = typeof args.index === "number" ? `Tab ${args.index}` : "The current tab";
  return `browser_tabs close is refused: ${which} (${page.url()}) is one of the person's own tabs, not one the agent opened, and in attach mode turno never closes those. Ask the person to close it if it should go.`;
}

/**
 * Attach mode: the agent works in one of the user's tabs only after choosing it with
 * `browser_tabs` select. When the agent's own current tab closes, upstream moves to a neighbouring
 * tab, which can be the user's; a call there is refused until the agent selects it or opens a tab.
 */
function refuseUnchosenUserTab(
  name: string,
  backend: BrowserBackendInstance,
  governor: TabGovernor,
  chosen: WeakSet<Page>,
): string | undefined {
  if (name === "browser_tabs" || name === "browser_close") return undefined;
  const unchosen = unchosenUserTab(backend, governor, chosen);
  if (!unchosen) return undefined;
  const { page, index } = unchosen;
  return `${name} is refused: the current tab (${index >= 0 ? `tab ${index}, ` : ""}${page.url()}) is one of the person's own tabs, which became current when the agent's tab closed. Open a tab of your own with browser_tabs new, or, if the person wants you to work in this one, select it with browser_tabs select first.`;
}

/**
 * Attach mode: the current tab when it is one of the person's that the agent has not selected
 * (it became current when the agent's own tab closed), with its index; else undefined.
 */
function unchosenUserTab(
  backend: BrowserBackendInstance,
  governor: TabGovernor,
  chosen: WeakSet<Page>,
): { page: Page; index: number } | undefined {
  const context = backendContext(backend);
  const page = context?.currentTab()?.page;
  if (!page || page.isClosed() || governor.governs(page) || chosen.has(page)) return undefined;
  return { page, index: context?.tabs().findIndex((t) => t.page === page) ?? -1 };
}

/** The sections of a stock result that describe the current tab, by title and by JSON key. */
const CURRENT_TAB_SECTIONS = ["Page", "Modal state", "WebMCP tools", "Snapshot", "Events", "Paused"];
const CURRENT_TAB_KEYS = [
  "page",
  "modal state",
  "modalState",
  "webmcpTools",
  "webmcp tools",
  "snapshot",
  "events",
  "paused",
];

/** How `agentTabClosedNote` starts, and the Note section that holds it. */
const AGENT_TAB_CLOSED = "The agent's tab closed, and the tab now current";
const USER_TAB_NOTE = new RegExp(`(^|\\n)### Note\\n${AGENT_TAB_CLOSED}`);

/**
 * Whether a result's text holds the note of `agentTabClosedNote`: a `### Note` section that starts
 * with it, or in JSON `turno.agentTabClosed`. Page text that merely quotes it does not count.
 */
function holdsUserTabNote(text: string, json: boolean): boolean {
  if (json) {
    try {
      const turno = (JSON.parse(text) as { turno?: { agentTabClosed?: unknown } }).turno;
      if (typeof turno?.agentTabClosed === "string") return true;
    } catch {
      /* not JSON: a text result */
    }
  }
  return USER_TAB_NOTE.test(text);
}

/** What a result says instead of the person's tab that became current when the agent's tab closed. */
function agentTabClosedNote(index: number): string {
  return `${AGENT_TAB_CLOSED}${index >= 0 ? ` (tab ${index})` : ""} is one of the person's own tabs, which the agent has not selected: this result shows nothing of it. Open a tab of your own with browser_tabs new, or, if the person wants you to work in that tab, select it with browser_tabs select.`;
}

/** Where a call's files come from and may go: what `withoutUnchosenUserTab` may remove. */
interface WrittenFiles {
  /** The folder upstream's links are relative to: the call's `_meta.cwd`, else the client's. */
  relativeTo: string;
  /** Upstream's output folders for this call (`outputDir` in upstream's context). */
  roots: readonly string[];
  /** The file the agent named with `filename`, resolved, when it did. */
  own?: string;
}

/** Upstream's output folder for a client folder: the config's, else `.playwright-mcp` there or in the temp folder. */
function outputRoots(config: McpConfig, cwd: string): string[] {
  if (config.outputDir) return [resolve(config.outputDir)];
  const base = config.skillMode ? ".playwright-cli" : ".playwright-mcp";
  return [join(cwd, base), join(tmpdir(), base)];
}

/** The real path of a file, or undefined when it does not exist. */
function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Removes a file upstream wrote of the person's tab, from a link in the result. Only a file inside
 * upstream's output folder, or the one the agent named itself: page text in a result can look like
 * a link, and must never remove anything else.
 */
function removeWritten(link: string, files: WrittenFiles): void {
  const real = realPath(isAbsolute(link) ? link : resolve(files.relativeTo, link));
  if (!real) return;
  const inside = files.roots.some((root) => {
    const base = realPath(root);
    if (!base) return false;
    const rel = relative(base, real);
    return rel !== "" && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
  });
  const own = files.own !== undefined && realPath(files.own) === real;
  if (!inside && !own) return;
  try {
    rmSync(real, { force: true });
  } catch {
    /* best effort: the result leaves it out either way */
  }
}

/**
 * Attach mode: when the tab now current is one of the person's that the agent never selected (its
 * own tab closed and upstream moved there), the result leaves out what upstream read of that tab
 * (its page line, snapshot, dialog and events), and the snapshot file upstream wrote of it is
 * removed. With `index`, a note says why (once per tab: `callStock`). The tab list stays, as
 * `browser_tabs` list shows it.
 */
export function withoutUnchosenUserTab(
  result: ToolResult,
  index: number | undefined,
  json: boolean,
  files: WrittenFiles,
): ToolResult {
  const note = index === undefined ? undefined : agentTabClosedNote(index);
  const noted = (r: ToolResult) => (note ? withNote(r, `### Note\n${note}`, json, "agentTabClosed", note) : r);
  const first = result.content[0];
  // Images are the agent's own tab's: a screenshot is taken before the result is put together.
  if (!first || first.type !== "text") return noted(result);
  const text = (first as { text: string }).text;
  let kept: string;
  if (json) {
    try {
      const payload = JSON.parse(text) as Record<string, unknown>;
      const snapshot = payload.snapshot as { file?: unknown } | undefined;
      if (typeof snapshot?.file === "string") removeWritten(snapshot.file, files);
      for (const key of CURRENT_TAB_KEYS) delete payload[key];
      kept = JSON.stringify(payload, null, 2);
    } catch {
      kept = text;
    }
  } else {
    kept = text
      .split(/^(?=### )/m)
      .filter((part) => {
        const [head, line] = part.split("\n", 2);
        const title = head?.slice(4).trim();
        if (!title || !CURRENT_TAB_SECTIONS.includes(title)) return true;
        // Upstream's link is the section's first line, as its own parser reads it.
        const link = title === "Snapshot" ? /^- \[Snapshot\]\(([^)]+)\)$/.exec(line ?? "")?.[1] : undefined;
        if (link) removeWritten(link, files);
        return false;
      })
      .join("")
      .trimEnd();
  }
  return noted({ ...result, content: [{ ...first, text: kept }, ...result.content.slice(1)] });
}

/**
 * Attach mode: the downloads the call started, which Chrome saved where it saves the person's
 * (`attach-tabs.ts`). A navigation to a download fails upstream ("Download is starting"), as
 * Playwright hears of no download then; it did start one, which the result says instead.
 */
function withDownloads(
  result: ToolResult,
  downloads: readonly Download[],
  name: string,
  args: Record<string, unknown>,
  json: boolean,
): ToolResult {
  const first = result.content[0];
  const text = first?.type === "text" ? (first as { text: string }).text : "";
  const started = result.isError === true && name === "browser_navigate" && /Download is starting/.test(text);
  if (!started && !downloads.length) return result;
  const note = downloadsNote(downloads.length ? downloads : [{ url: String(args.url), name: "" }]);
  if (!started) return withTrailer(result, "Downloads", note, "downloads", json);
  return {
    content: [
      {
        type: "text",
        text: json ? JSON.stringify({ turno: { downloads: note } }, null, 2) : `### Downloads\n${note}`,
      },
    ],
  };
}

/**
 * A script's result when the page's web storage could not be read after it: what the script
 * returned is shown only once the read has run, so it waits for the next call. The result's modal
 * state (the dialog the page shows) stays, for the agent to answer it. When a window opened during
 * the call kept the read from finishing (`opened`), the result says so and what to read next with
 * another call, the window or, once it closed, the page, instead of running the script again.
 */
function unreadScriptResult(
  name: string,
  result: ToolResult,
  json: boolean,
  stalled = "",
  opened?: StorageSeen["opened"],
): ToolResult {
  const modal = modalSection(result);
  if (opened)
    return errorResult(
      `${name} ran, but ${opened === "closed" ? "a window opened and closed during this call; its result is held. Read the page in a separate call." : "a window opened during this call; its result is held. Read the new window in a separate call."}${stalled || (modal ? ` If the page shows a dialog, answer it with browser_handle_dialog first.\n\n${modal}` : " What the script did in the page stays done.")}`,
      json,
    );
  return errorResult(
    `${name} ran, but its result is not shown: this page's web storage could not be read after it, or the script left the page's origin, or a page it opened closed or moved to another site, and a script's result is shown only once it has been. What the script did in the page stays done. If the page shows a dialog, answer or dismiss it with browser_handle_dialog first, then read the page with a separate call.${name === "browser_run_code_unsafe" ? "" : " A script that opens a page of another site, or sends a page it opened to another site, has its result withheld each time it runs: open the page with one call, then read it with another."}${stalled}${modal ? `\n\n${modal}` : ""}`,
    json,
  );
}

/** The "### Modal state" section of a result, if it has one. */
function modalSection(result: ToolResult): string | undefined {
  return result.content
    .map((part) =>
      part.type === "text"
        ? /^### Modal state\n[\s\S]*?(?=^### |$(?![\s\S]))/m.exec((part as { text: string }).text)?.[0]
        : undefined,
    )
    .find((section) => section !== undefined)
    ?.trimEnd();
}

/** Rebuilds only literal `undefined` or `null` and the dialog. Unsafe code can omit `undefined`. */
function emptyScriptResult(name: string, result: ToolResult, json: boolean): ToolResult | undefined {
  if (result.isError || !result.content.length || result.content.some((part) => part.type !== "text")) return;
  const text = result.content.map((part) => (part as { text: string }).text).join("\n");
  const none = name === "browser_run_code_unsafe" ? "undefined" : undefined;
  // In JSON mode the stock tools answer in JSON; browser_evaluate_page answers in sections.
  if (json && text.trimStart().startsWith("{")) {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    const value = "result" in payload ? (payload as { result: unknown }).result : none;
    if (value !== "undefined" && value !== "null") return;
    return { content: [{ type: "text", text: JSON.stringify({ result: value }, null, 2) }] };
  }
  // The result is the first section; any other section (the code, a snapshot) is not read.
  const first = /^### ([^\n]*)\n([\s\S]*?)(?=\n### |$(?![\s\S]))/.exec(text);
  const value = first?.[1] === "Result" ? first[2]!.trim() : first?.[1] === "Ran Playwright code" ? none : undefined;
  if (value !== "undefined" && value !== "null") return;
  const modal = modalSection(result);
  return { content: [{ type: "text", text: `### Result\n${value}${modal ? `\n\n${modal}` : ""}` }] };
}

/** The sentence that names another tab of the script's group whose read did not finish, if any. */
function stalledTab(seen: StorageSeen, tabs: { tabs(): { page: Page }[] } | undefined): string {
  const stalled = seen.stalled;
  if (!stalled || stalled.page.isClosed()) return "";
  // Numbered as browser_tabs lists them.
  const index = tabs?.tabs().findIndex((tab) => tab.page === stalled.page) ?? -1;
  const tab = index >= 0 ? `Tab ${index} (${stalled.page.url()})` : `The tab at ${stalled.page.url()}`;
  return stalled.dialog
    ? ` ${tab} shows a dialog: select it with browser_tabs and answer it with browser_handle_dialog${seen.opened ? "" : ", then run the script again"}.`
    : seen.opened
      ? ""
      : ` ${tab} did not answer in time.`;
}

/** Attach mode: a `browser_tabs` select that made one of the user's tabs current says so. */
function userTabSelected(
  name: string,
  args: Record<string, unknown>,
  backend: BrowserBackendInstance,
  governor: TabGovernor,
  result: ToolResult,
  json: boolean,
  chosen: WeakSet<Page>,
): ToolResult {
  if (name !== "browser_tabs" || args.action !== "select" || result.isError) return result;
  const page = backendContext(backend)?.currentTab()?.page;
  if (!page || governor.governs(page)) return result;
  chosen.add(page);
  return withNote(
    result,
    `### The person's tab\nTab ${args.index} is one of the person's own tabs, not one the agent opened: navigating or acting here changes their page, and turno will not close it.`,
    json,
    "personTab",
    { index: args.index, url: page.url() },
  );
}

/** Waits for the screenshots the recording takes in the background, when there is one. */
async function shotsTaken(running: Running): Promise<void> {
  await running.recording?.settled();
}

/**
 * A tab that closes while `browser_tabs` lists the tabs (a popup the policy takes back, a page that
 * closes itself) fails the whole list with that tab's "Target page, context or browser has been
 * closed", as an error result or thrown. The list changes nothing, so it runs once more while the
 * browser is still open; a second failure comes back as it is.
 */
export async function listOnceMore(
  name: string,
  args: Record<string, unknown>,
  run: () => Promise<ToolResult>,
  open: () => boolean,
): Promise<ToolResult> {
  if (name !== "browser_tabs" || (args.action ?? "list") !== "list") return await run();
  const closedUnder = (text: string) => /Target page, context or browser has been closed/.test(text) && open();
  try {
    const result = await run();
    const first = result.content[0];
    const text = first?.type === "text" ? (first as { text: string }).text : "";
    return result.isError && closedUnder(text) ? await run() : result;
  } catch (error) {
    if (!closedUnder(error instanceof Error ? error.message : String(error))) throw error;
    return await run();
  }
}

function isOpen(context: BrowserContext): boolean {
  return context.browser()?.isConnected() ?? true;
}

/**
 * A page that closes its own tab during or right after an action (an authorization popup that
 * calls `window.close()` once the person allows access) can close it while the action still waits
 * on the page (`locator.click: Target page, context or browser has been closed`, as on Linux) or
 * while upstream reads the snapshot for the result (`ariaSnapshot: ...`), and the action, which
 * ran, would come back as an error. True when that is what happened: the error says so and the
 * page did close (waited for up to 2 s, as upstream moves to a neighbouring tab when it hears of it).
 */
async function closedOwnTab(page: Page | undefined, name: string, result: ToolResult): Promise<boolean> {
  if (!page || !result.isError || name === "browser_snapshot") return false;
  const first = result.content[0];
  const text = first?.type === "text" ? (first as { text: string }).text : "";
  if (!/\w+(\.\w+)?: Target page, context or browser has been closed/.test(text)) return false;
  if (!page.isClosed()) await page.waitForEvent("close", { timeout: 2_000 }).catch(() => {});
  return page.isClosed();
}

/**
 * The result of an action whose page closed its own tab (`closedOwnTab`): the snapshot of the tab
 * now current, after a note. With `hidden` (attach mode: that tab is one of the person's the agent
 * has not selected), no snapshot of it is taken; `withoutUnchosenUserTab` says why.
 */
async function afterOwnClose(
  backend: BrowserBackendInstance,
  args: Record<string, unknown>,
  hidden: boolean,
): Promise<ToolResult> {
  const json = !!(args._meta as { json?: boolean } | undefined)?.json;
  if (hidden) {
    const done = "The page closed its own tab after the action.";
    return {
      content: [{ type: "text", text: json ? JSON.stringify({ result: done }, null, 2) : `### Result\n${done}` }],
    };
  }
  const snapshot = await backend.callTool("browser_snapshot", args._meta ? { _meta: args._meta } : {});
  const head = snapshot.content[0];
  if (snapshot.isError || head?.type !== "text" || json) return snapshot;
  const note = "### Note\nThe page closed its own tab after the action; this is the tab now current.\n";
  return {
    ...snapshot,
    content: [{ ...head, text: note + (head as { text: string }).text }, ...snapshot.content.slice(1)],
  };
}

/**
 * The config of one launch: a copy, so a change for this session (a batch's snapshot-free
 * steps) does not reach another, with the identity's `settle` unless the user set
 * Playwright's own `--timeout-settle`, `PLAYWRIGHT_MCP_TIMEOUT_SETTLE` or `timeouts.settle` in a
 * config file, which win.
 */
export function configForSession(config: McpConfig, cliOptions: Record<string, unknown>, tuning: Tuning): McpConfig {
  const timeouts = { ...config.timeouts };
  if (tuning.settleMs !== undefined && !userSetSettle(config, cliOptions)) timeouts.settle = tuning.settleMs;
  return { ...config, timeouts, snapshot: { ...config.snapshot } };
}

function userSetSettle(config: McpConfig, cliOptions: Record<string, unknown>): boolean {
  if (cliOptions.timeoutSettle !== undefined) return true;
  if (!config.configFile) return false;
  try {
    const file = JSON.parse(readFileSync(resolve(config.configFile), "utf8")) as { timeouts?: { settle?: unknown } };
    return file.timeouts?.settle !== undefined;
  } catch {
    return false;
  }
}

/**
 * This server's own NEEDS_AUTH while it holds: for `NEEDS_AUTH_HOLD_MS`, and only while health.json
 * still holds the same record (a `turno browser login`, or another server's check, moves it on).
 */
function heldNeedsAuth(identity: IdentityRef, hold: { needsAuth?: HealthRecord }): HealthRecord | undefined {
  const held = hold.needsAuth;
  const last = readHealth(identity.id, identity.env);
  const url = healthCheckOf(identity)?.check.url;
  if (held && held.url === url && last?.status === "needs_auth" && last.checkedAt === held.checkedAt)
    if (Date.now() - Date.parse(held.checkedAt) < NEEDS_AUTH_HOLD_MS) return held;
  hold.needsAuth = undefined;
  return undefined;
}

/** After NEEDS_AUTH, fail at once for a short while instead of opening Chrome on every call. */
function refuseWhileNeedsAuth(identity: IdentityRef, hold: { needsAuth?: HealthRecord }): void {
  const held = heldNeedsAuth(identity, hold);
  if (held) throw new NeedsAuthError(needsAuthMessage(identity.id, held));
}

/** The refusal of an identity that is not signed in: browser_login launches again after it. */
class NeedsAuthError extends Error {}

/**
 * Where browser_login goes first on a browser that waits for a sign-in, when its page is on none
 * of the site's origins: the health check's page when the site may be filled there (signed out,
 * it usually leads to the sign-in form), else the site's first origin. The vault keeps origins,
 * not the sign-in page itself.
 */
function signInUrlOf(identity: IdentityRef, site: VaultSite): string | undefined {
  const url = healthCheckOf(identity)?.check.url;
  return url && originAllowed(site, url) ? url : site.origins[0];
}

/** The check a launch runs: identity.json's own, else the one `login` found (a guess). */
function healthCheckOf(identity: IdentityRef): { check: HealthCheck; detected: boolean } | undefined {
  const own = readIdentitySettings(identity.id, identity.env)?.health;
  if (own) return { check: own, detected: false };
  // `false` (the user turned it off) runs no check, not even the found one.
  const detected = own === undefined && readDetectedHealth(identity.id, identity.env);
  return detected ? { check: detected, detected: true } : undefined;
}

/**
 * Once an identity's Chrome runs: watch its pages for challenges (the reputation
 * log) and, when identity.json has a health check that is due, run it; a page without the
 * proof of a signed-in session throws NEEDS_AUTH, and the call fails with that message. A launch
 * for browser_login (`repair`) throws nothing: it returns the NEEDS_AUTH the browser then waits
 * on (`signInGate`), this server's own while it holds (no check then), else its check's.
 */
async function afterIdentityLaunch(
  identity: IdentityRef,
  launched: LaunchedBrowser,
  hold: { needsAuth?: HealthRecord },
  repair: boolean,
  onChallenge?: (event: Omit<ChallengeEvent, "ts">) => void,
  onCheck?: (page: Page, found: Promise<PageChallenge | undefined>) => void,
): Promise<HealthRecord | undefined> {
  const { id, env } = identity;
  watchChallenges(
    launched.context,
    (event) => {
      onChallenge?.(event);
      try {
        recordChallenge(id, env, { ...event, engine: launched.engine, browser: launched.browser });
      } catch {
        /* the log is best effort; a full disk must not break a tool call */
      }
    },
    onCheck ? { onCheck: (page, found) => onCheck(page as unknown as Page, found) } : {},
  );
  const found = healthCheckOf(identity);
  if (!found) return undefined;
  const held = repair && !found.detected ? heldNeedsAuth(identity, hold) : undefined;
  if (held) return held;
  if (!healthDue(readHealth(id, env), found.check)) return undefined;
  const record = await runHealthCheck(launched.context as unknown as HealthContext, found.check);
  writeHealth(id, env, record);
  if (record.status !== "needs_auth") return undefined;
  process.stderr.write(
    `turno-browser-mcp: ${id} needs a new sign-in (${record.detail} at ${new UrlMask().text(record.url)})\n`,
  );
  // The check `login` found is a guess: it is run and reported, but it never refuses the launch.
  if (found.detected) return undefined;
  hold.needsAuth = record;
  if (repair) return record;
  throw new NeedsAuthError(needsAuthMessage(id, record));
}

/**
 * identity.json as the server starts: its opt-in keys and its policy. The tool list is fixed for
 * the life of the server (natural language actions per connection), so turning a feature on or
 * changing the policy takes a restart; turning a feature off is honored at the next call, since
 * each opt-in tool reads identity.json again. An invalid file lists nothing extra (the first
 * launch reports the problem).
 */
function startSettings(identity: IdentityRef | undefined): IdentitySettings | undefined {
  if (!identity) return undefined;
  try {
    return readIdentitySettings(identity.id, identity.env);
  } catch {
    return undefined;
  }
}

/**
 * A capability (`--caps`, the config's `capabilities`) whose every tool the policy turns off
 * would add nothing but a way around it: the server refuses to start with one.
 */
function refuseCaps(
  config: McpConfig,
  policy: IdentityPolicy | undefined,
  disabled: ReadonlyMap<string, string>,
  identity: IdentityRef | undefined,
): void {
  if (!policy || !identity) return;
  const all = upstream().tools.browserTools;
  for (const cap of config.capabilities ?? []) {
    const of = all.filter((t) => t.capability === cap);
    if (of.length && of.every((t) => disabled.has(t.schema.name)))
      throw new Error(
        `--caps ${cap} does not go with the policy of browser identity "${identity.id}": it turns off ${of.map((t) => t.schema.name).join(", ")}. Start the server without that capability.`,
      );
  }
}

/** The system locale, read once per process (on macOS it runs `defaults`). */
let systemLocaleRead: { value: string | undefined } | undefined;
let systemProxyRead: { value: SystemProxy | undefined } | undefined;

/** The system's proxy, read once per process: Chrome itself reads it again as it changes. */
function cachedSystemProxy(): SystemProxy | undefined {
  systemProxyRead ??= { value: systemProxy() };
  return systemProxyRead.value;
}

function cachedSystemLocale(): string | undefined {
  systemLocaleRead ??= { value: systemLocale() };
  return systemLocaleRead.value;
}

/** `{ [key]: value }`, or nothing when the value is undefined. */
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/**
 * The capabilities the server lists: the server's own `--caps` (or its config's) when given,
 * else the defaults (`defaults.ts`): vision, pdf, devtools (not in attach mode, nor with
 * record.traces, which uses the same tracer), network (not in attach mode or when the policy
 * turns it off) and storage (not in attach mode or when the policy turns it off). `off` says why
 * each default capability left out is off.
 */
function defaultCaps(
  config: McpConfig,
  settings: IdentitySettings | undefined,
  options: HostOptions,
): { config: McpConfig; off: Map<string, string> } {
  if (config.capabilities) {
    const given = config.capabilities;
    const off = DEFAULT_CAPS.filter((cap) => !given.includes(cap)).map(
      (cap) => [cap, "the server's --caps leaves it out"] as const,
    );
    return { config, off: new Map(off) };
  }
  const engine = startEngine(settings, options);
  const policy = options.identity ? settings?.policy : undefined;
  const effective = resolveDefaults(settings, {
    identity: options.identity !== undefined,
    engine,
    ...(policy ? { policy } : {}),
  });
  const off = new Map<string, string>();
  for (const cap of DEFAULT_CAPS) {
    const { value, origin } = effective.caps[cap];
    if (value !== true) off.set(cap, origin.from === "auto" ? origin.because : "it is off");
  }
  return { config: { ...config, capabilities: DEFAULT_CAPS.filter((cap) => !off.has(cap)) }, off };
}

/** The engine the flags and identity.json pick as the server starts (`chrome` when they do not resolve). */
function startEngine(
  settings: IdentitySettings | undefined,
  options: Pick<HostOptions, "engineFlags" | "engine" | "identity">,
): string {
  try {
    const kind = engineChoice(options.engineFlags ?? options.engine?.flags ?? {}, settings, options.identity?.env).kind;
    return kind === "default" ? "chrome" : kind;
  } catch {
    return "chrome"; // the first launch reports a bad engine setting
  }
}

/** The tools a host for `options` lists, and why it refuses the others; nothing launches or listens. */
function hostTools(options: HostOptions) {
  const { tools } = upstream();
  const atStart = startSettings(options.identity);
  const webkit = startEngine(atStart, options) === "webkit";
  if (webkit && (options.live?.live || options.live?.waitMs || atStart?.live?.enabled)) throw new Error(WEBKIT_LIVE);
  if (webkit && atStart?.sidePanel === true) throw new Error(WEBKIT_PANEL);
  const given = options.config.capabilities;
  const { config, off } = defaultCaps(options.config, atStart, options);
  const policy = options.identity ? atStart?.policy : undefined;
  const consent = options.identity !== undefined && consented(atStart, policy);
  // The identity's pace, with the request times kept from earlier servers (`pace-gate.ts`); with
  // none, its route waits for a cool-down.
  const pace = options.identity
    ? new PaceGate(atStart?.pace ?? {}, join(identityStateDir(options.identity.id, options.identity.env), "pace.json"))
    : undefined;
  // The tools a policy turns off are not listed, and the session's browser does not know them.
  const disabled = disabledTools(policy);
  // A call to a tool of a capability left out is refused before the browser starts, with why.
  const offTools = new Map<string, string>(
    [...tools.browserTools, ...(options.turnoTools ?? TURNO_TOOLS)]
      .map((t) => [t.schema.name, t.capability ?? ""] as const)
      .filter(([name, cap]) => off.has(cap) && !disabled.has(name))
      .map(
        ([name, cap]) => [name, `${name} is not available: the ${cap} capability is off (${off.get(cap)}).`] as const,
      ),
  );
  // Only a capability the server was given is refused: a default one the policy turns off is left out.
  refuseCaps(options.config, policy, disabled, options.identity);
  const clash = capsEngineClash(startEngine(atStart, options), given);
  if (clash) throw new Error(clash);
  if (pace?.paces && startEngine(atStart, options) === "lightpanda")
    throw new Error(
      `engine "lightpanda" does not go with the identity's pace: read mode is not paced. Drop --engine lightpanda, or the pace (turno-browser set ${options.identity?.id} --no-pace)`,
    );
  const supported = (tool: UpstreamTool | TurnoTool) => !webkit || !webkitRefusal(tool.schema.name);
  const stock = guardedWrites(
    clickFollowTools(withoutRefusedRouteFields(pdfOptionTools(tools.filteredTools(config)))),
  ).filter((t) => !disabled.has(t.schema.name) && supported(t));
  // The model for natural language actions and the captcha solver, from identity.json and the
  // server's environment; the client's sampling is added per connection in `listTools`.
  const identityEnv = options.identity?.env;
  const actFallback = identityEnv ? (options.providers?.actFallback ?? resolveActFallback(identityEnv)) : undefined;
  const actKey = atStart?.act as ActKey;
  const actOn = (sampling: boolean) => !!actFallback && actListed(actKey, actFallback, sampling);
  const captcha = identityEnv ? resolveCaptchaSource(atStart?.captcha, identityEnv) : undefined;
  // Scripts in the page's own context: when the environment asks for them (a bad value fails here),
  // or the identity's consent does; the policy's `evaluate` leaves them out either way.
  const pageScripts = pageScriptsOn(identityEnv ?? process.env) || consent;
  // Consent lists browser_solve_captcha without a key too: it clicks a checkbox itself, on Chrome.
  const captchaClick = consent && atStart?.captcha !== false && startEngine(atStart, options) === "chrome";
  const turnoTools = [
    ...(options.turnoTools ?? TURNO_TOOLS),
    ...optInTools({ act: actOn(true), captcha: (!!captcha && captcha.kind !== "none") || captchaClick, pageScripts }),
  ].filter((t) => !disabled.has(t.schema.name) && !offTools.has(t.schema.name) && supported(t));
  checkTurnoTools(turnoTools, tools.browserTools);
  const turno = new Map(turnoTools.map((t) => [t.schema.name, t]));
  const schemas = [...stock.map((t) => t.schema), ...turnoTools.map((t) => t.schema)];
  // A client without sampling sees them only when the environment or identity.json has a model.
  const withoutSampling = actOn(false) ? schemas : schemas.filter((t) => !ACT_TOOL_NAMES.includes(t.name));
  // What each tool left out answers when called, as the session's policy check words it.
  const refused = new Map<string, string>(offTools);
  if (webkit) {
    for (const tool of [...tools.browserTools, ...(options.turnoTools ?? TURNO_TOOLS)]) {
      const reason = webkitRefusal(tool.schema.name);
      if (reason) {
        refused.set(tool.schema.name, reason);
        offTools.set(tool.schema.name, reason);
      }
    }
  }
  for (const name of policy && options.identity ? disabled.keys() : [])
    refused.set(name, policyRefusal({ id: options.identity!.id, policy: policy! }, name, {})!);
  return {
    config,
    given,
    policy,
    typeCodes: (atStart?.typeCodes === true || consent) && !policy?.disabled?.includes("type_codes"),
    consent,
    captchaClick: captchaClick && turno.has("browser_solve_captcha"),
    offTools,
    refused,
    stock,
    turno,
    schemas,
    withoutSampling,
    actFallback,
    captcha,
    pace,
  };
}

/**
 * `do <id> tools`: what the identity's background server lists to `do` (a client without
 * sampling) and refuses, from the same config a server started now resolves, without starting one.
 */
export async function identityTools(
  identity: IdentityRef,
): Promise<{ tools: ToolSchemaJson[]; refused: Map<string, string> }> {
  // A bad identity.json throws: a server reports it at its first launch, and this launches nothing.
  readIdentitySettings(identity.id, identity.env);
  const config = await upstream().tools.resolveCLIConfigForMCP({}, identity.env);
  const { withoutSampling, refused } = hostTools({ config, cliOptions: {}, identity });
  return { tools: withoutSampling.map(toMcpTool), refused };
}

/** Builds the host for a resolved config: tool list, engine and session factory. */
export function createHost(options: HostOptions): Host {
  const { cliOptions } = options;
  const tools = hostTools(options);
  const { config, given, policy, offTools, stock, turno, schemas, withoutSampling, actFallback, captcha, pace } = tools;
  const stockSchemas = new Map(stock.map((t) => [t.schema.name, t.schema.inputSchema]));
  const stockTypes = new Map(stock.map((t) => [t.schema.name, t.schema.type]));
  const engine = options.engine ?? createEngine(config, options.engineFlags, undefined, options.privateNetwork);
  const engineFlags = options.engineFlags ?? engine.flags ?? {};
  const sessionsByName = new Map<string, number>();
  const title = (clientInfo: ClientInfo) => {
    const count = (sessionsByName.get(clientInfo.clientName) ?? 0) + 1;
    sessionsByName.set(clientInfo.clientName, count);
    return count > 1 ? `${clientInfo.clientName} (${count})` : clientInfo.clientName;
  };
  const redactor = new Redactor({ onePass: onePassByEnv() });
  // Read as the server starts, so the first call seldom waits for the secret store.
  const vaultRedaction = options.identity
    ? new VaultRedaction(options.identity, redactor, options.vaultStore)
    : undefined;
  void vaultRedaction?.refresh();
  // What the server says on stderr (server.log for a background server) leaves through it too.
  const stopRedacting = options.identity ? redactStream(process.stderr, redactor) : undefined;
  const guard = new VaultGuard();
  const agentCode = new AgentCode();
  // A page the guard holds is one a value went into: a route with a body of its own stays off its site.
  const captureHolds = new CaptureHolds();
  guard.onMark = (page) => {
    agentCode.filled(page);
    captureHolds.mark(page);
  };
  // A one-time code helper the variable names wrongly is said once as the server starts.
  const helperProblem = options.identity ? codeHelperState(options.identity.env).problem : undefined;
  if (helperProblem) process.stderr.write(`turno-browser-mcp: ${helperProblemNote(helperProblem)}\n`);
  const live = options.identity ? liveServerFor(options, options.identity, redactor, guard) : undefined;
  const shared = {
    config,
    cliOptions,
    stock,
    stockSchemas,
    stockTypes,
    offTools,
    turno,
    engine,
    tuning: options.tuning ?? {},
    redactor,
    guard,
    agentCode,
    typeCodes: tools.typeCodes,
    consent: tools.consent,
    captchaClick: tools.captchaClick,
    storage: new StorageGuard(redactor),
    health: {},
    ...(vaultRedaction ? { vaultRedaction } : {}),
    tabLocks: options.tabLocks ?? {},
    engineFlags,
    pressure: options.memory ?? memoryPressureProbe(),
    snapshotForm: options.snapshot ?? snapshotForm(),
    nearest: options.nearest ?? nearestSetting(undefined),
    changeWaits: options.changeWaits ?? changeWaitsSetting(undefined),
    strictCaptures: options.strictCaptures ?? strictCapturesSetting(undefined),
    captureCover: options.captureCover ?? captureCoverSetting(undefined),
    captureHolds,
    fastActions: options.fastActions ?? fastActionsSetting(undefined),
    relay: options.relay ?? relaySetting(undefined, options.identity?.env ?? process.env),
    ...(given ? { caps: given } : {}),
    ...(live ? { live } : {}),
    ...(options.identity ? { identity: options.identity } : {}),
    ...(options.vaultStore ? { vaultStore: options.vaultStore } : {}),
    ...(options.providers ? { providers: options.providers } : {}),
    ...(policy ? { policy } : {}),
    ...(pace ? { pace } : {}),
    ...(actFallback ? { actFallback } : {}),
    ...(captcha && captcha.kind !== "none" && turno.has("browser_solve_captcha")
      ? { solver: captchaSourceLabel(captcha) }
      : {}),
  };
  return {
    config,
    ...(live ? { live } : {}),
    ...(options.privateNetwork ? { allowOwnPort: options.privateNetwork.allowHostPort } : {}),
    redact: (text) => redactor.text(text),
    ...(stopRedacting ? { close: stopRedacting } : {}),
    ...(pace ? { holding: () => pace.holding() } : {}),
    listTools: (client) => (client?.sampling === false ? withoutSampling : schemas).map(toMcpTool),
    factory: {
      name: SERVER_INFO.name,
      nameInConfig: "playwright",
      version: SERVER_INFO.version,
      toolSchemas: schemas,
      create: async () => new SessionBackend(shared, title),
    },
  };
}

/**
 * The live view server of an identity, when `--live` or identity.json `live.enabled` turns it
 * on; it starts listening at once, so a pause works before the browser starts.
 */
function liveServerFor(
  options: HostOptions,
  identity: IdentityRef,
  redactor: Redactor,
  guard: VaultGuard,
): LiveServer | undefined {
  const settings = (): IdentitySettings | undefined => {
    try {
      return readIdentitySettings(identity.id, identity.env);
    } catch {
      return undefined; // the first launch reports a bad identity.json
    }
  };
  const policy = resolveLive(settings()?.live, options.live);
  if (startEngine(settings(), options) === "webkit") return undefined;
  if (!policy.enabled) return undefined;
  const log = (line: string) => process.stderr.write(`turno-browser-mcp: ${line}\n`);
  const server = new LiveServer({
    compact: options.compact ?? false,
    identity,
    policy,
    guard,
    redactor,
    ...(verifyFlowsEnabled(identity.env)
      ? {
          verifyFlow: (flow, context) =>
            verifySavedFlow(
              flow,
              settings()?.policy?.allowedDomains ||
                options.config.network?.allowedOrigins?.length ||
                options.config.network?.blockedOrigins?.length
                ? undefined
                : context,
            ),
        }
      : {}),
    ...(options.vaultStore ? { vaultStore: options.vaultStore } : {}),
    headless: options.config.browser.launchOptions?.headless === true,
    // Before a launch, the engine identity.json and the flags would pick.
    viewRefusal: (engine) => {
      if (engine) return viewRefusal(engine);
      try {
        return viewRefusal(engineChoice(options.engineFlags ?? options.engine?.flags ?? {}, settings()).kind);
      } catch {
        return undefined;
      }
    },
    log,
    uiLocale: () => uiLocale(settings()),
    openWindow: (url) => openLiveWindow(url, identity.env),
  });
  server.start().catch((error) => log(`the live view did not start: ${(error as Error).message}`));
  return server;
}

/**
 * The live view in an app window of the person's own Chromium browser (`cli/app-window.ts`), as
 * `turno-browser live` opens it; for the side panel's button. False when none was found.
 */
async function openLiveWindow(url: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const app = appWindowCommand(url);
  if (!app) return false;
  return await new Promise<boolean>((resolve) => {
    const child = spawn(app.command, app.args, { stdio: "ignore", env, detached: true, windowsHide: true });
    child.on("error", () => resolve(false));
    child.on("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

/** The workspace roots the client offers, as upstream reads them (first root, or cwd). */
async function clientInfoOf(server: Server): Promise<ClientInfo> {
  let cwd = process.cwd();
  if (server.getClientCapabilities()?.roots) {
    const { roots } = await server.listRoots().catch(() => ({ roots: [] as { uri: string }[] }));
    for (const root of roots) {
      try {
        cwd = fileURLToPath(new URL(root.uri));
        break;
      } catch {
        /* not a file URL: try the next root */
      }
    }
  }
  return { cwd, clientName: server.getClientVersion()?.name ?? "Playwright MCP" };
}

/**
 * MCP sampling for a tool call, when the client declared it. `relatedRequestId` in `_meta` is
 * how mcpd routes a server's request back to the session whose call is in flight (several
 * sessions share one server with `"sharing": "tabs"`).
 */
function samplerFor(server: Server, requestId: string | number): Sampler | undefined {
  if (!server.getClientCapabilities()?.sampling) return undefined;
  return async (request, signal) => {
    const result = await server.createMessage(
      {
        ...request,
        includeContext: "none",
        temperature: 0,
        _meta: { relatedRequestId: requestId },
      },
      { ...(signal ? { signal } : {}), timeout: 600_000 },
    );
    const content = result.content as { type: string; text?: string } | { type: string; text?: string }[];
    const parts = Array.isArray(content) ? content : [content];
    return {
      text: parts
        .filter((p) => p.type === "text")
        .map((p) => p.text ?? "")
        .join("\n"),
      model: result.model,
    };
  };
}

/** Progress notifications for a call whose client gave a progress token. */
function progressFor(
  token: string | number | undefined,
  send: (notification: { method: "notifications/progress"; params: Record<string, unknown> }) => Promise<void>,
): Progress | undefined {
  if (token === undefined) return undefined;
  return (elapsedMs, message) => {
    void send({
      method: "notifications/progress",
      params: { progressToken: token, progress: Math.round(elapsedMs / 1000), message },
    }).catch(() => {});
  };
}

/** The one session backend that every connection of a shared host uses (`shareHost`). */
interface SharedBackend {
  /** The backend, created on the first use, with the first connection's client info. */
  get(server: Server): Promise<SessionBackend>;
  /** The backend when it exists, without creating it. */
  peek(): Promise<SessionBackend> | undefined;
  /** The servers connected now, told when the page's tools change. */
  servers: Set<Server>;
}

/**
 * An MCP server for one connection of this host, on any transport: with its own session
 * backend (stdio, one browser per connection), or on the backend of a shared host.
 */
function createServer(host: Host, shared?: SharedBackend): Server {
  // The experimental capability asks mcpd to say when a client session ends (`session.ts`).
  const server = new Server(SERVER_INFO, {
    capabilities: { tools: { listChanged: true }, experimental: { [SESSION_CAPABILITY]: {} } },
  });
  let own: Promise<SessionBackend> | undefined;
  const session = (): Promise<SessionBackend> => {
    if (shared) return shared.get(server);
    own ??= (async () => {
      const clientInfo = await clientInfoOf(server);
      const b = (await host.factory.create(clientInfo)) as SessionBackend;
      await b.initialize(clientInfo);
      b.on("dynamictoolschange", () => void server.sendToolListChanged().catch(() => {}));
      return b;
    })();
    own.catch(() => {
      own = undefined;
    });
    return own;
  };
  const existing = () => (shared ? shared.peek() : own);
  shared?.servers.add(server);
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const live = await existing()?.catch(() => undefined);
    const sampling = Boolean(server.getClientCapabilities()?.sampling);
    return {
      tools: [...host.listTools({ sampling }), ...(live?.dynamicTools() ?? [])] as ToolSchemaJson[] as never,
    };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    try {
      const b = await session();
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const meta = request.params._meta;
      const sessionId = sessionFromMeta(meta);
      // The agent behind the call: mcpd says it; on a shared host each connection is one agent.
      const client = clientFromMeta(meta) ?? (shared && sessionId ? server.getClientVersion()?.name : undefined);
      const result = await b.callTool(
        request.params.name,
        args,
        extra.signal,
        sessionId,
        samplerFor(server, extra.requestId),
        client,
        progressFor(meta?.progressToken, extra.sendNotification),
      );
      return mergeTextParts(result) as CallToolResult;
    } catch (error) {
      let text: string;
      try {
        text = host.redact(String(error));
      } catch {
        // Never the raw error: it may hold a value the redactor was hiding.
        text = "The tool failed, and its error could not be redacted, so it is not shown.";
      }
      return { content: [{ type: "text", text: `### Error\n${text}` }], isError: true };
    }
  });
  server.fallbackNotificationHandler = async (notification) => {
    // On a shared host the sessions are the connections, which the host ends itself.
    if (shared || notification.method !== SESSION_ENDED_METHOD) return;
    const session = sessionFromMeta({ [SESSION_META_KEY]: notification.params?.session });
    if (session !== undefined) await (await own?.catch(() => undefined))?.endSession(session);
  };
  const previous = server.onclose;
  server.onclose = () => {
    previous?.();
    if (shared) shared.servers.delete(server);
    else {
      // The live view and pending diagnostics can still log after the stdio connection ends.
      // Keep stderr redaction active until the process exits.
      void own?.then((b) => b.dispose()).catch(() => {});
    }
  };
  return server;
}

/**
 * The media features the browser was launched with: a `--config` file's `contextOptions`, `null`
 * where it set none. A tab goes back to these when the
 * session that emulated something there ends; a page's `null` alone is Chrome's own, not these.
 */
function launchMedia(options: Record<string, unknown> = {}): Parameters<Page["emulateMedia"]>[0] {
  const value = (key: string) => (typeof options[key] === "string" ? options[key] : null);
  const keys = ["colorScheme", "reducedMotion", "forcedColors", "contrast"];
  return { media: null, ...Object.fromEntries(keys.map((k) => [k, value(k)])) };
}

/**
 * One browser for many connections: the background server's host. Each connection gets its own
 * MCP server, and every one of them calls the same session backend, so the connections share the
 * identity's one Chrome the way mcpd's client sessions share one stdio server. The caller puts
 * each connection's client session in the `_meta` of its calls (`SESSION_META_KEY`), which keys
 * the tabs of `"sharing": "tabs"`, and ends it with `endSession`.
 */
export interface SharedHost {
  /** Serves one connection on `transport`. Closing it leaves the browser open. */
  connect(transport: Transport): Promise<Server>;
  /**
   * A client session ended: with `"sharing": "tabs"` its tabs are free at once. `everyTab`: it had
   * the browser to itself, so every tab goes back to the browser's own media features.
   */
  endSession(session: string, everyTab?: boolean): Promise<void>;
  /** The open browser's tabs (`SessionBackend.tabRows`); empty while none is open. Starts nothing. */
  tabs(): Promise<TabRow[]>;
  /** Closes the browser. */
  dispose(): Promise<void>;
}

export function shareHost(host: Host): SharedHost {
  let backend: Promise<SessionBackend> | undefined;
  const servers = new Set<Server>();
  const shared: SharedBackend = {
    servers,
    peek: () => backend,
    get(server) {
      backend ??= (async () => {
        const clientInfo = { cwd: process.cwd(), clientName: server.getClientVersion()?.name ?? "Playwright MCP" };
        const b = (await host.factory.create(clientInfo)) as SessionBackend;
        await b.initialize(clientInfo);
        // A background server is a new start, whoever's client asked for it, by name or not.
        b.newStart();
        b.on("dynamictoolschange", () => {
          for (const s of servers) void s.sendToolListChanged().catch(() => {});
        });
        return b;
      })();
      backend.catch(() => {
        backend = undefined;
      });
      return backend;
    },
  };
  return {
    async connect(transport) {
      const server = createServer(host, shared);
      await server.connect(transport);
      return server;
    },
    async endSession(session, everyTab) {
      await (await backend?.catch(() => undefined))?.endSession(session, everyTab);
    },
    async tabs() {
      return (await (await backend?.catch(() => undefined))?.tabRows()) ?? [];
    },
    async dispose() {
      const b = await backend?.catch(() => undefined);
      backend = undefined;
      await b?.dispose();
    },
  };
}

/** Serves the host: stdio by turno, `--port` by upstream's HTTP server. */
export async function serve(host: Host, transport?: Transport): Promise<Server | undefined> {
  if (host.config.server.port !== undefined && !transport) {
    await upstream().tools.start(host.factory, host.config.server);
    const { port, host: bind } = host.config.server;
    if (port > 0 && (bind === "127.0.0.1" || bind === "::1" || bind === "0.0.0.0"))
      host.allowOwnPort?.(port, bind === "::1" ? "::1" : "127.0.0.1");
    return undefined;
  }
  const server = createServer(host);
  await server.connect(transport ?? new StdioServerTransport());
  return server;
}

/** Accepted upstream options whose effect the host replaces. */
export function mcpOptionWarnings(
  options: Record<string, unknown>,
  { background, engine, browserFlag }: { background?: boolean; engine?: string; browserFlag?: boolean } = {},
): string[] {
  const warnings: string[] = [];
  if (options.bind) warnings.push("--bind has no effect: turno chooses its browser binding and name from the session.");
  if (options.ignoreRoots)
    warnings.push("--ignore-roots has no effect: turno uses the workspace roots the client supplies.");
  if (background && options.allowedHosts)
    warnings.push("--allowed-hosts has no effect with --background: turno chooses the background server address.");
  const engineFlag = engine === "attach" ? "--attach" : `--engine ${engine}`;
  if (engine === "attach" || engine === "camoufox" || engine === "lightpanda") {
    if (browserFlag) warnings.push(`--browser has no effect on browser launch with ${engineFlag}.`);
    for (const [key, flag] of [
      ["executablePath", "--executable-path"],
      ["sandbox", options.sandbox === false ? "--no-sandbox" : "--sandbox"],
    ] as const) {
      if (options[key] !== undefined) warnings.push(`${flag} has no effect on browser launch with ${engineFlag}.`);
    }
  }
  if (options.headless && (engine === "attach" || engine === "lightpanda"))
    warnings.push(`--headless has no effect on browser launch with ${engineFlag}.`);
  return warnings;
}

/**
 * Parses the Playwright MCP flags with upstream's definitions and serves them with turno's
 * host. Mirrors the action of upstream's program: exit watchdog, `--vision`, `tracing`, config.
 */
export async function runHost(
  args: string[],
  options: {
    compact?: boolean;
    identity?: IdentityRef;
    tuning?: TuningFlags;
    engineFlags?: EngineFlags;
    /** Whether the user supplied `--browser` before turno supplied its default. */
    browserFlag?: boolean;
    live?: LiveFlags;
    /** `--nearest`, resolved with `TURNO_BROWSER_NEAREST` (`nearestSetting`). */
    nearest?: boolean;
    /** `--change-waits`, resolved with `TURNO_BROWSER_CHANGE_WAITS` (`changeWaitsSetting`). */
    changeWaits?: boolean;
    /** `--strict-captures`, resolved with `TURNO_BROWSER_STRICT_CAPTURES` (`strictCapturesSetting`). */
    strictCaptures?: boolean;
    /** `--capture-cover`, resolved with `TURNO_BROWSER_CAPTURE_COVER` (`captureCoverSetting`). */
    captureCover?: boolean;
    blockPrivate?: PrivateNetworkOptions;
    fastActions?: boolean;
    relay?: boolean;
    /**
     * Serves the host instead of stdio or `--port` (`--background`). Such a server has no client
     * on stdin, so upstream's watchdog, which exits when stdin closes, is not installed.
     */
    serve?: (host: Host) => Promise<void>;
  } = {},
): Promise<void> {
  const { utils, core, version } = upstream();
  const {
    identity,
    tuning,
    engineFlags,
    live,
    nearest,
    changeWaits,
    browserFlag,
    strictCaptures,
    captureCover,
    compact,
    blockPrivate,
    fastActions,
    relay,
  } = options;
  const serveWith = options.serve;
  const Command = utils.program.constructor;
  const program = new Command().version(`Version ${version}`).name("Playwright MCP");
  upstream().tools.decorateMCPCommand(program);
  program.action(async (options) => {
    if (!serveWith) upstream().tools.setupExitWatchdog();
    if (options.vision) {
      console.error("The --vision option is deprecated, use --caps=vision instead");
      options.caps ??= [];
      (options.caps as string[]).push("vision");
    }
    if ((options.caps as string[] | undefined)?.includes("tracing")) (options.caps as string[]).push("devtools");
    const config = await upstream().tools.resolveCLIConfigForMCP(options);
    const engine = startEngine(startSettings(identity), {
      ...(identity ? { identity } : {}),
      ...(engineFlags ? { engineFlags } : {}),
    });
    for (const warning of mcpOptionWarnings(options, {
      background: serveWith !== undefined,
      browserFlag: browserFlag === true,
      engine,
    }))
      process.stderr.write(`turno-browser-mcp: ${warning}\n`);
    if (blockPrivate && config.server.port !== undefined && (!config.server.host || config.server.host === "localhost"))
      config.server.host = "127.0.0.1";
    let host: Host | undefined;
    const privateNetwork = blockPrivate
      ? await startPrivateNetwork(blockPrivate, (port) => host?.live?.listensOn(port) ?? false)
      : undefined;
    try {
      host = createHost({
        compact: compact ?? false,
        config,
        cliOptions: options,
        ...(identity ? { identity } : {}),
        ...(tuning ? { tuning } : {}),
        ...(engineFlags ? { engineFlags } : {}),
        ...(live ? { live } : {}),
        ...(nearest !== undefined ? { nearest } : {}),
        ...(changeWaits !== undefined ? { changeWaits } : {}),
        ...(strictCaptures !== undefined ? { strictCaptures } : {}),
        ...(captureCover !== undefined ? { captureCover } : {}),
        ...(privateNetwork ? { privateNetwork } : {}),
        ...(fastActions !== undefined ? { fastActions } : {}),
        ...(relay !== undefined ? { relay } : {}),
      });
      if (serveWith) await serveWith(host);
      else await serve(host);
    } catch (error) {
      privateNetwork?.close();
      throw error;
    }
  });
  try {
    await program.parseAsync(args, { from: "user" });
  } catch (error) {
    console.error((error as Error).message);
    core.utils.gracefullyProcessExitDoNotHang(1);
  }
}

/** Why the person cannot answer Chrome's passkey window: a headless Chrome has none to show. */
function passkeyUnseenReason(id: string | undefined): string {
  const b = names().browser;
  const login = id
    ? `, or to sign in to this site once in a window with \`${b} login ${id}\` after this session ends`
    : "";
  return `this Chrome runs without a window (--headless) and the live view shows only the page, never Chrome's own windows, so the person cannot see that window. Ask the person to start turno-browser-mcp without --headless${login}.`;
}

/** A result with the passkey notes a call takes, first (under `turno.passkey` in JSON). */
function withPasskeyNotes(result: ToolResult, notes: readonly PasskeyNote[], json: boolean): ToolResult {
  if (!notes.length) return result;
  const text = notes.map((n) => `### Passkey\n${n.text}`).join("\n\n");
  const all = notes.map((n) => ({ ...n.data, note: n.text }));
  const data = all.length === 1 ? all[0] : all;
  return withNote(result, text, json, "passkey", json ? data : text);
}

/** How a step ended, for a call that asked as text or as JSON. */
type StepResultOf = (json: boolean) => ToolResult;

/** The step table of a watch: every session of one browser shares its pause, and its step. */
const STEP_TABLES = new WeakMap<BrowserWatch, StepTable<StepResultOf>>();
function stepTableOf(watch: BrowserWatch): StepTable<StepResultOf> {
  const table = STEP_TABLES.get(watch) ?? new StepTable<StepResultOf>();
  STEP_TABLES.set(watch, table);
  return table;
}

/** A step's run as a result; a step that threw still ends (and its pause with it). */
function settledStep(params: StepParams, run: ReturnType<typeof runStep>): Promise<StepResultOf> {
  return run.then(
    (r) => (json: boolean) => stepRunResult(params, r, json),
    (error: unknown) => (json: boolean) => errorResult(`the person step failed: ${(error as Error).message}`, json),
  );
}

/** A passkey prompt's step ended: the passkey note this call carries says how. */
function passkeyStepResult(json: boolean): ToolResult {
  const text = "The person step for the page's passkey prompt has ended; the passkey section says how it went.";
  return {
    content: [{ type: "text", text: json ? JSON.stringify({ ended: true }, null, 2) : `### Person step\n${text}` }],
  };
}

/** Progress for a call that waits for a step, as a client that asked for it hears it. */
function stepProgress(progress: Progress): (elapsedMs: number) => void {
  return (ms) => progress(ms, `Waiting for the person (${formatPause(ms)})`);
}

/** Why the person cannot see a headless Chrome now, or undefined when the live view shows it. */
export function unseenReason(live: { viewerCount: number } | undefined, id: string | undefined): string | undefined {
  const b = names().browser;
  if (live && live.viewerCount > 0) return undefined;
  if (live && id)
    return `Chrome runs without a window here, so the person sees the page only in the live view, and it is not open. Ask the person to run \`${b} live ${id}\` (it opens the view in their browser), then call ${HUMAN_STEP_TOOL} again.`;
  const start = id
    ? `\`${b} set ${id} --live true\` and a new session, then \`${b} live ${id}\``
    : "an identity with the live view on";
  return `Chrome runs without a window here (--headless) and the live view is off, so the person cannot see the page. Ask the person to run the browser with a window (start turno-browser-mcp without --headless), or to turn the live view on (${start}), then call ${HUMAN_STEP_TOOL} again.`;
}

/** A result with the page snapshot of each of its text parts compacted (`snapshot-compact.ts`). */
function compactResult(result: ToolResult): ToolResult {
  let changed = false;
  const content = result.content.map((part) => {
    if (part.type !== "text") return part;
    const text = (part as { text: string }).text;
    const compact = compactResultText(text);
    if (compact === text) return part;
    changed = true;
    return { ...part, text: compact };
  });
  return changed ? { ...result, content } : result;
}
