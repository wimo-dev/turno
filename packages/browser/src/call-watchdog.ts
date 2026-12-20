import type { CallPhase } from "./timing.js";
import type { PaceGate } from "./pace-gate.js";
import { parseDuration } from "./units.js";

/**
 * The call watchdog. A tool call that never finishes (a script that waits on a page whose
 * scripts a dialog stopped, a Playwright call on a frozen tab) would hold the agent until its
 * client gives up, with no word of why; the browser itself stays usable. Past its limit the call
 * is answered with an error that says what was still pending and what the page shows, and the
 * server goes on serving: the next calls run, browser_handle_dialog among them. The work of the
 * call that ran over is not undone; a value it returns later is dropped.
 *
 * A dialog a page opens while a call runs is answered at once: when the call has not finished
 * a second after the dialog opened and the dialog still shows, the call is answered with it, so
 * the agent can answer the dialog instead of waiting out the limit.
 *
 * Tools that wait by design are left alone: for a person (a person step, a passkey, a sign-in
 * waiting for approval), for a model (act, extract, observe), for a condition the agent named
 * (`browser_wait_for`), for a solver, or for many steps (batch, replay). The tools that run a
 * script (`browser_evaluate`, `browser_evaluate_page`, `browser_run_code_unsafe`) have a longer limit of their own
 * (`TURNO_BROWSER_SCRIPT_TIMEOUT`, 10 minutes) while their script runs, since a bulk fetch or a
 * download can take long; before and after it they have the call limit (`ScriptLimit`). A dialog
 * still answers them at once. A call held while the person has the browser (the live view's
 * pause) is not counted against the limit either.
 */

const CALL_TIMEOUT_VAR = "TURNO_BROWSER_CALL_TIMEOUT";
const SCRIPT_TIMEOUT_VAR = "TURNO_BROWSER_SCRIPT_TIMEOUT";

/** A script's own limit: a fetch of many pages or a wait for a download is long on purpose. */
export const DEFAULT_SCRIPT_TIMEOUT_MS = 600_000;

/** Below the 120 s after which common MCP clients give up on a call themselves. */
export const DEFAULT_CALL_TIMEOUT_MS = 90_000;

/** A call that is not a script tool's is answered by then however long pace held it, before those clients give up. */
export const HELD_CALL_ANSWER_BY_MS = 115_000;

/** The most of a call's limit that starting the browser and opening the call's tab may leave uncounted. */
export const OPENING_UNCOUNTED_MS = 30_000;

/**
 * The call's opening (starting the browser, opening its tab) inside `[since, now]`: its span, the
 * time of it that goes uncounted, and whether the call has its page. Undefined: the call opens nothing.
 */
export type Opening = (
  since: number,
  now: number,
) => { from: number; to: number; ms: number; done: boolean } | undefined;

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

/** How long a call may go on once a dialog opened before it is answered with the dialog. */
export const DIALOG_GRACE_MS = 1_000;

function durationVar(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const ms = parseDuration(raw);
  if (ms === undefined) throw new Error(`${name} must be a duration like "90s", "2m" or "0" (no limit), not "${raw}"`);
  return ms;
}

/** The limit from `TURNO_BROWSER_CALL_TIMEOUT` (`"90s"`, `"2m"`, `"0"` for none), or the default. */
export function callTimeoutMs(env: NodeJS.ProcessEnv): number {
  return durationVar(env, CALL_TIMEOUT_VAR, DEFAULT_CALL_TIMEOUT_MS);
}

/** A script tool's limit, from `TURNO_BROWSER_SCRIPT_TIMEOUT` (default 10 minutes). */
export function scriptTimeoutMs(env: NodeJS.ProcessEnv): number {
  return durationVar(env, SCRIPT_TIMEOUT_VAR, DEFAULT_SCRIPT_TIMEOUT_MS);
}

/** What a withheld dialog's message reads as, wherever it would show (`OpenDialog.withheld`). */
export const WITHHELD_DIALOG_MESSAGE =
  "[withheld: this page holds values browser_login filled from the vault, or its scripts may reach a page that does]";

/** A dialog a page shows: no script of that page runs until it is answered. */
export interface OpenDialog {
  type: string;
  message: string;
  /** The message is not shown: a script may have put a filled vault value in it (`heldNear`). */
  withheld?: boolean;
}

/** What the answer to a call that ran over says. */
export interface Stuck {
  tool: string;
  limitMs: number;
  /** The part of the call that had not finished, like "browser_click itself". */
  pending: string;
  /** The phase the call was in as it was answered (`CallClock.phase`), when no part is named. */
  step?: CallPhase;
  url?: string;
  dialogs: readonly OpenDialog[];
  /** `"dialog"`: answered because a dialog opened during the call, before the limit. */
  reason?: "limit" | "dialog";
  /** Where a `ScriptLimit` was: its limit ran from the start or the end of the call's script. */
  phase?: ScriptPhase;
  /**
   * The call's action had not started when it was answered, and now never starts (the host's
   * answered mark, `host.ts`): it was not run, and the agent may call it again.
   */
  notRun?: boolean;
}

/** What each phase of a call is, in the watchdog's answer (`timing.ts`). */
const STEP_WORDS: Record<CallPhase, string> = {
  resolve: "the reading of its target",
  guard: "the checks turno runs on the page around the action",
  paceHold: "the pace's hold for its slot",
  map: "the mapping of its target",
  post: "the step after the action",
  action: "the action",
  settle: "the wait after the action for the page to be done with it",
  effect: "the check of what the action did",
  observe: "the reads of the page after the call",
  serialize: "the redaction of its result",
};

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

export function stuckMessage(s: Stuck): string {
  const where = s.url ? ` on ${s.url}` : "";
  const why =
    s.reason === "dialog"
      ? `${s.tool} did not finish once the page${where} opened a dialog`
      : `${s.tool} did not finish within ${seconds(s.limitMs)}${s.phase ? PHASE_FROM[s.phase] : ""}${where}`;
  const lines = [
    `${why}, so this server answers it now and keeps serving: the next calls run. Still pending: ${s.pending}${s.step ? ` (in ${STEP_WORDS[s.step]})` : ""}. ${
      s.notRun
        ? `${s.tool} was not run: its action had not started, and it will not start now. You may call it again.`
        : "What it did in the browser stays done, and its result, if it comes, is dropped."
    }`,
  ];
  for (const d of s.dialogs)
    lines.push(
      d.withheld
        ? `- the page shows an "${d.type}" dialog whose message is withheld: the page holds values browser_login filled from the vault, or its scripts may reach a page that does, and a script may have put them in the message. The page runs no script until it is answered, which holds any call that waits on it. Answer it with browser_handle_dialog.`
        : `- the page shows an "${d.type}" dialog with message "${d.message}": the page runs no script until it is answered, which holds any call that waits on it. Answer it with browser_handle_dialog.`,
    );
  if (!s.dialogs.length)
    lines.push("Look at the page with browser_snapshot or browser_tabs before you try the call again.");
  return lines.join("\n");
}

export type ScriptPhase = "before" | "script" | "after";

const PHASE_FROM: Record<ScriptPhase, string> = {
  before: "",
  script: " of the start of its script",
  after: " of the end of its script and of any wait of the tool after it",
};

/**
 * A script tool's limit in three phases: the call limit until its script starts (the checks
 * before it, which a page that never finishes loading holds), the script's own limit while it
 * runs, and the call limit again after it. Each is counted from the change.
 */
export class ScriptLimit {
  phase: ScriptPhase = "before";
  /** Set by `watchCall`: counts the new limit from now. */
  onChange: (() => void) | undefined;
  constructor(
    private readonly callMs: number,
    private readonly scriptMs: number,
  ) {}

  get ms(): number {
    return this.phase === "script" ? this.scriptMs : this.callMs;
  }

  scriptStarted(): void {
    if (this.phase !== "before") return;
    this.phase = "script";
    this.onChange?.();
  }

  scriptReturned(): void {
    if (this.phase === "after") return;
    this.phase = "after";
    this.onChange?.();
  }
}

/** A late storage recheck can use an advisory while any dialog it covers still shows. */
export function dialogRecheck(open: () => readonly OpenDialog[]) {
  let cut!: () => void;
  const pending = () => new Promise<void>((resolve) => (cut = resolve));
  let signal = pending();
  let warned: readonly OpenDialog[] | undefined;
  const stillOpen = (dialogs: readonly OpenDialog[]) => open().some((dialog) => dialogs.includes(dialog));
  return {
    notice() {
      const dialogs = open();
      return () => {
        if (!stillOpen(dialogs)) return;
        warned = dialogs;
        cut();
      };
    },
    wait() {
      if (warned && !stillOpen(warned)) {
        warned = undefined;
        signal = pending();
      }
      return signal;
    },
  };
}

/** The dialogs of the call's browser, for the watchdog. */
export interface DialogWatch {
  /** True while a page shows a dialog. */
  open(): boolean;
  /** Calls `listener` each time a page opens a dialog; returns what stops it. */
  on(listener: () => void): () => void;
  /** How long the call may go on once a dialog opened; default `DIALOG_GRACE_MS`. */
  graceMs?: number;
  /** Captures a group recheck advisory when the dialog grace period starts. */
  recheckNotice?(): () => void;
  /**
   * Asked once the grace ran out with a dialog still open: whether that dialog still holds the
   * call. A call that moved to another tab (a new one) is not held by the dialog of the one it
   * left. Absent: it does.
   */
  stillHolds?(): Promise<boolean>;
}

/**
 * `work`'s value, or `stuck()`'s once `limit` passed (0: no limit) or, with `dialogs`, once a
 * dialog opened (or showed when the call began) and still shows a grace period later. While
 * `held()` (the person has the browser), neither counts: the limit counts again in full from the end
 * of the pause (`pauseEnded`, also one that began and ended between two looks), or, for a pause
 * with no end time, from the first look after it, which comes a second after it at most. A
 * `ScriptLimit` that changes is counted again from the change. Either limit is extended by the time
 * the call's own pace holds (`pace`) ran since it began counting, looked at once a second at most,
 * and by one limit at most over the whole call: the holds of every phase draw on that one limit,
 * the smallest the call counted under, so back-to-back holds cannot hold the answer off for good.
 * A call that is not a script tool's is answered by `HELD_CALL_ANSWER_BY_MS` at the latest (a
 * limit set past it gets no extension); no limit stays none. The call's opening (`opening`) is
 * not counted either, up to `OPENING_UNCOUNTED_MS`: it draws on the same extension as the holds,
 * and a hold inside it counts once.
 */
export async function watchCall<T>(
  work: Promise<T>,
  limit: number | ScriptLimit,
  held: () => boolean,
  stuck: (reason: "limit" | "dialog") => T | Promise<T>,
  dialogs?: DialogWatch,
  pace?: { gate: PaceGate; session: string },
  pauseEnded?: () => number | undefined,
  opening?: Opening,
  checkBeforeAction?: (expired: () => boolean) => void,
): Promise<T> {
  const limitMs = () => (typeof limit === "number" ? limit : limit.ms);
  if (typeof limit === "number" && !limit && !dialogs) return await work;
  let timer: NodeJS.Timeout | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  let recheckTimer: NodeJS.Timeout | undefined;
  let stop: (() => void) | undefined;
  const over = new Promise<"limit" | "dialog">((resolve) => {
    // When the limit now counts from (the call, a change of phase, the person's pause): holds since extend it.
    let start = Date.now();
    // The extension the holds before `start` drew already, and the most it may reach.
    let spent = 0;
    let most = limitMs();
    // Whether the person's pause ran at the last look (or as the call began): what it held since extended nothing.
    let paused = held();
    // What the call's holds since `start` add to the limit, a hold inside its opening left out.
    const holdsMs = (now: number) => {
      if (!pace) return 0;
      const heldSince = (since: number) => pace.gate.heldMs(pace.session, since);
      const open = opening?.(start, now);
      return heldSince(start) - (open && open.to > open.from ? heldSince(open.from) - heldSince(open.to) : 0);
    };
    // The holds draw on what is left of their extension; the opening adds up to
    // OPENING_UNCOUNTED_MS; together never past the cap a call that is not a script's is answered by.
    const cap = () =>
      typeof limit === "number" ? Math.max(0, HELD_CALL_ANSWER_BY_MS - limit) : Number.POSITIVE_INFINITY;
    const extension = (now: number) => {
      const open = opening?.(start, now);
      const opened = Math.min(open?.ms ?? 0, OPENING_UNCOUNTED_MS);
      return {
        ms: Math.min(Math.min(holdsMs(now), most - spent) + opened, cap()),
        most: Math.min(most - spent + OPENING_UNCOUNTED_MS, cap()),
        opening: open !== undefined && !open.done && opened < OPENING_UNCOUNTED_MS,
      };
    };
    const from = (now: number, charge = true) => {
      if (charge) spent += Math.min(holdsMs(now), most - spent);
      start = now;
    };
    const updatePause = () => {
      // A pause that ended since the count began, even between two looks: it counts again from
      // its end. A pause with no end time (a person step) shows only at the first look after it.
      const inPause = held();
      const ended = pauseEnded?.();
      if (!inPause && ended !== undefined && ended > start) from(ended, false);
      else if (inPause || paused) from(Date.now(), !paused);
      paused = inPause;
    };
    // An action may be ready before a due timer gets its turn on the event loop.
    checkBeforeAction?.(() => {
      if (!limitMs()) return false;
      updatePause();
      if (paused) arm();
      const now = Date.now();
      if (now < start + limitMs() + extension(now).ms) return false;
      resolve("limit");
      return true;
    });
    const arm = (ms = limitMs(), restart = false) => {
      if (restart) from(Date.now(), !paused);
      clearTimeout(timer);
      if (!limitMs()) return;
      most = Math.min(most || limitMs(), limitMs());
      // A number never changes; a script tool's limit that drops on a change of phase leaves nothing past it.
      if (typeof limit === "number") most = Math.min(most, Math.max(0, HELD_CALL_ANSWER_BY_MS - limit));
      else spent = Math.min(spent, most);
      // In the pause a look comes once a second at most, so the count restarts at most 1 s after it ends.
      const wait = held() ? Math.min(ms, 1_000) : ms;
      timer = setTimeout(() => {
        updatePause();
        const now = Date.now();
        const extra = extension(now);
        const left = start + limitMs() + extra.ms - now;
        if (left <= 0) resolve("limit");
        else {
          // While a hold or the opening runs, a look comes once a second, never past the extension's end.
          if (extra.opening) return arm(Math.min(left, 1_000));
          const growing = pace?.gate.holding(pace.session);
          const last = start + limitMs() + extra.most - now;
          arm(growing ? Math.min(Math.max(left, Math.min(limitMs(), 1_000)), last) : left);
        }
      }, wait);
      timer.unref?.();
    };
    arm();
    if (typeof limit !== "number") limit.onChange = () => arm(undefined, true);
    if (dialogs) {
      const grace = dialogs.graceMs ?? DIALOG_GRACE_MS;
      const look = () => {
        clearTimeout(graceTimer);
        clearTimeout(recheckTimer);
        const notice = dialogs.recheckNotice?.();
        // Like the grace, no advisory while the person has the browser: it would cut a read the watchdog does not answer.
        recheckTimer = notice && setTimeout(() => held() || notice(), Math.max(0, grace - 100));
        recheckTimer?.unref?.();
        graceTimer = setTimeout(() => {
          if (!dialogs.open() || held()) return;
          if (!dialogs.stillHolds) return resolve("dialog");
          void dialogs
            .stillHolds()
            .catch(() => true)
            .then((holds) => {
              if (holds && dialogs.open() && !held()) resolve("dialog");
            });
        }, grace);
        graceTimer.unref?.();
      };
      stop = dialogs.on(look);
      if (dialogs.open()) look();
    }
  });
  try {
    const first = await Promise.race([work.then((value) => ({ value })), over]);
    if (typeof first === "object") return first.value;
    // The late result has nowhere to go; an error it ends with must not surface as unhandled.
    work.catch(() => {});
    return await stuck(first);
  } finally {
    clearTimeout(timer);
    clearTimeout(graceTimer);
    clearTimeout(recheckTimer);
    stop?.();
    if (typeof limit !== "number") limit.onChange = undefined;
  }
}
