/**
 * `turno-browser/page`: the observation and action layer of the MCP server, for a program that
 * already drives a Playwright or patchright page in its own process. Nothing here starts a
 * browser, a server or an identity, and nothing reads files or the environment.
 *
 * - `compactSnapshot`, `readPart`, `tableOfContents`, `interactiveRefs`: text in, text out, over
 *   the snapshot Playwright writes with `page.ariaSnapshot({ mode: "ai" })` (Playwright 1.59 or
 *   newer, or patchright). Refs stay Playwright's, so `page.locator("aria-ref=e5")` finds what a
 *   compact snapshot names.
 * - `SnapshotTracker` and `snapshotDelta`: after an action, only what changed on the page.
 * - `settleAfter`: run an action and wait until the page is done with it, instead of a fixed sleep.
 *   Its timings are options, `ignoreRequests` leaves analytics out (`TELEMETRY_REQUESTS` is a
 *   starting list), and `onReport` hears how each wait ended (`SettleReport`).
 *
 * The names and shapes here follow semver with the package.
 */
export {
  compactSnapshot,
  interactiveRefs,
  readPart,
  tableOfContents,
} from "./snapshot-compact.js";
export { type SnapshotDelta, SnapshotTracker, type SnapshotView, snapshotDelta } from "./snapshot-delta.js";
export {
  type SettleCDPSession,
  type SettleContext,
  type SettleFrame,
  type SettleOptions,
  type SettlePage,
  type SettleReport,
  type SettleRequest,
  TELEMETRY_REQUESTS,
  settleAfter,
} from "./action-wait.js";
