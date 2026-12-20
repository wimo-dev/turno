import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Where one tool call spent its time. Each field is milliseconds rounded to 0.1, left out when
 * the call never ran that phase; `resultTokens` is the size of the result, not a time.
 *
 * - `guard`: the checks that stand between the agent and the page (sensitive fields, the policy,
 *   the pace, the stored session values, a covered element);
 * - `paceHold`: the time the pace held the call back for its slot;
 * - `action`: the tool itself, the wait after it excluded;
 * - `settle`: the wait after an action for the page to be done with it (`action-wait.ts`);
 * - `observe`: what runs after the call (the recording, the reads of the page);
 * - `serialize`: the redactor over the result, which every result leaves through;
 * - `resultTokens`: the size of the result (`resultTokens`).
 *
 * `resolve`, `map`, `post` and `effect` are named for the steps that measure them later; no
 * call sets them yet.
 */
export type ActionTiming = {
  resolve?: number;
  guard?: number;
  paceHold?: number;
  map?: number;
  post?: number;
  action?: number;
  settle?: number;
  effect?: number;
  observe?: number;
  serialize?: number;
  resultTokens?: number;
};

/** A phase of a call (`ActionTiming`, without `resultTokens`, which is not a time). */
export type CallPhase = Exclude<keyof ActionTiming, "resultTokens">;
type Phase = keyof ActionTiming;

/** The order a call goes through its phases in, which is the order a report lists them in. */
const PHASES: readonly Phase[] = [
  "resolve",
  "guard",
  "paceHold",
  "map",
  "post",
  "action",
  "settle",
  "effect",
  "observe",
  "serialize",
  "resultTokens",
];

interface Span {
  readonly phase: Phase;
  readonly from: number;
  readonly parent: Span | undefined;
  /** What the spans started inside this one took: not this phase's time. */
  inside: number;
}

/**
 * The clock of one tool call. A span is exclusive: one started inside another (the settle inside
 * the action) is taken out of the outer one, so the phases add up to the time the call spent in
 * them instead of counting a stretch twice. The spans of a call are taken to nest.
 */
export class CallClock {
  private readonly totals = new Map<Phase, number>();
  private innermost: Span | undefined;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Starts a span of `phase`; the function it returns ends it (the first time it is called). */
  start(phase: Phase): () => void {
    const span: Span = { phase, from: this.now(), parent: this.innermost, inside: 0 };
    this.innermost = span;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const took = this.now() - span.from;
      this.add(phase, Math.max(0, took - span.inside));
      if (span.parent) span.parent.inside += took;
      if (this.innermost === span) this.innermost = span.parent;
    };
  }

  /** The phase the call is in now (its innermost open span), if any: the watchdog names it. */
  get phase(): CallPhase | undefined {
    const phase = this.innermost?.phase;
    return phase === "resultTokens" ? undefined : phase;
  }

  /** Adds `ms` to `phase` (for `resultTokens`, a count of tokens). */
  add(phase: Phase, ms: number): void {
    this.totals.set(phase, (this.totals.get(phase) ?? 0) + ms);
  }

  /** What the call took so far, each phase rounded to 0.1. */
  snapshot(): ActionTiming {
    const timing: ActionTiming = {};
    for (const phase of PHASES) {
      const total = this.totals.get(phase);
      if (total !== undefined) timing[phase] = Math.round(total * 10) / 10;
    }
    return timing;
  }
}

const clocks = new AsyncLocalStorage<CallClock>();

/** The clock of the call this code runs for, so deep code needs no clock handed down to it. */
export function currentClock(): CallClock | undefined {
  return clocks.getStore();
}

/** Runs `work` (and everything it awaits) on `clock`. */
export function withClock<T>(clock: CallClock, work: () => T): T {
  return clocks.run(clock, work);
}

/** Runs `work` as a span of `phase` on the call's clock, if there is one. */
export async function timed<T>(phase: Phase, work: () => Promise<T>): Promise<T> {
  const end = currentClock()?.start(phase);
  try {
    return await work();
  } finally {
    end?.();
  }
}

/** The tokens a result costs the model: its text and the data of its images, at 4 characters a token, as the bench counts. */
export function resultTokens(result: { content: readonly { type: string; [key: string]: unknown }[] }): number {
  let chars = 0;
  for (const part of result.content) {
    if (typeof part.text === "string") chars += part.text.length;
    else if (typeof part.data === "string") chars += part.data.length;
  }
  return Math.ceil(chars / 4);
}

/**
 * `result` with `text` as its last part. When it carries its timing (`_meta.timing`), the
 * timing's `resultTokens` counts the part too: the size is of the result as it leaves.
 */
export function withLastText<
  R extends { content?: readonly { type: string; [key: string]: unknown }[]; _meta?: unknown },
>(result: R, text: string): R {
  const content = [...(result.content ?? []), { type: "text", text }];
  const meta = result._meta as { timing?: ActionTiming } | undefined;
  return {
    ...result,
    content,
    ...(meta?.timing
      ? { _meta: { ...meta, timing: { ...meta.timing, resultTokens: resultTokens({ content }) } } }
      : {}),
  };
}

/** A call's timing as `do --metrics` prints it: `guard 0.4 ms, action 12.1 ms, ..., result 310 tokens`. */
export function describeTiming(timing: ActionTiming): string {
  return PHASES.flatMap((phase) => {
    const value = timing[phase];
    if (value === undefined) return [];
    return [phase === "resultTokens" ? `result ${value} tokens` : `${phase} ${value} ms`];
  }).join(", ");
}
