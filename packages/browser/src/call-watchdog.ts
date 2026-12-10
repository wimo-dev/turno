import { parseDuration } from "./units.js";

/**
 * The call watchdog. A tool call that never finishes (a script that waits on a page whose
 * scripts a dialog stopped, a Playwright call on a frozen tab) would hold the agent until its
 * client gives up, with no word of why; the browser itself stays usable. Past its limit the call
 * is answered with an error that says what was still pending and what the page shows, and the
 * server goes on serving: the next calls run, browser_handle_dialog among them. The work of the
 * call that ran over is not undone; a value it returns later is dropped.
 *
 * Tools that wait by design are left alone: for a person (a person step, a passkey, a sign-in
 * waiting for approval), for a model (act, extract, observe), for a condition the agent named
 * (`browser_wait_for`), for a solver, or for many steps (batch, replay). A call held while the
 * person has the browser (the live view's pause) is not counted against the limit either.
 */

const CALL_TIMEOUT_VAR = "TURNO_BROWSER_CALL_TIMEOUT";

/** Below the 120 s after which common MCP clients give up on a call themselves. */
export const DEFAULT_CALL_TIMEOUT_MS = 90_000;

/** Tools that wait by design, which the watchdog leaves alone. */
export const UNWATCHED_TOOLS: ReadonlySet<string> = new Set([
  "browser_act",
  "browser_batch",
  "browser_extract",
  "browser_login",
  "browser_observe",
  "browser_passkey_register",
  "browser_replay",
  "browser_request_human",
  "browser_resume",
  "browser_solve_captcha",
  "browser_wait_for",
]);

/** The limit from `TURNO_BROWSER_CALL_TIMEOUT` (`"90s"`, `"2m"`, `"0"` for none), or the default. */
export function callTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env[CALL_TIMEOUT_VAR];
  if (raw === undefined || raw.trim() === "") return DEFAULT_CALL_TIMEOUT_MS;
  const ms = parseDuration(raw);
  if (ms === undefined)
    throw new Error(`${CALL_TIMEOUT_VAR} must be a duration like "90s", "2m" or "0" (no limit), not "${raw}"`);
  return ms;
}

/** A dialog a page shows: no script of that page runs until it is answered. */
export interface OpenDialog {
  type: string;
  message: string;
}

/** What the answer to a call that ran over says. */
export interface Stuck {
  tool: string;
  limitMs: number;
  /** The part of the call that had not finished, like "browser_click itself". */
  pending: string;
  url?: string;
  dialogs: readonly OpenDialog[];
}

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

export function stuckMessage(s: Stuck): string {
  const where = s.url ? ` on ${s.url}` : "";
  const lines = [
    `${s.tool} did not finish within ${seconds(s.limitMs)}${where}, so this server answers it now and keeps serving: the next calls run. Still pending: ${s.pending}. What it did in the browser stays done, and its result, if it comes, is dropped.`,
  ];
  for (const d of s.dialogs)
    lines.push(
      `- the page shows an "${d.type}" dialog with message "${d.message}": the page runs no script until it is answered, which holds any call that waits on it. Answer it with browser_handle_dialog.`,
    );
  if (!s.dialogs.length)
    lines.push("Look at the page with browser_snapshot or browser_tabs before you try the call again.");
  return lines.join("\n");
}

/**
 * `work`'s value, or `stuck()`'s once `limitMs` passed. While `held()` (the person has the
 * browser), the time does not count: the watchdog looks again after another `limitMs`.
 */
export async function watchCall<T>(
  work: Promise<T>,
  limitMs: number,
  held: () => boolean,
  stuck: () => T | Promise<T>,
): Promise<T> {
  if (!limitMs) return await work;
  let timer: NodeJS.Timeout | undefined;
  const over = new Promise<"over">((resolve) => {
    const arm = () => {
      timer = setTimeout(() => (held() ? arm() : resolve("over")), limitMs);
      timer.unref?.();
    };
    arm();
  });
  try {
    const first = await Promise.race([work.then((value) => ({ value })), over]);
    if (first !== "over") return first.value;
    // The late result has nowhere to go; an error it ends with must not surface as unhandled.
    work.catch(() => {});
    return await stuck();
  } finally {
    clearTimeout(timer);
  }
}
