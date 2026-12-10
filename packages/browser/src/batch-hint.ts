/**
 * A hint, once per client session, toward `browser_batch` for an agent that opens pages one call
 * at a time: on its third successful `browser_navigate` since its last batch. An agent that visits
 * a list of pages to read something on each otherwise spends two calls per page (navigate, then a
 * snapshot or a find), each with a model turn; one batch of [navigate, find] pairs does it in one.
 */

/** The navigation, counted since the session's last batch, whose result carries the hint. */
const BATCH_HINT_AFTER = 3;

/** A tool whose result a batch step returns on its line, for the example. */
export type BatchReader = "browser_find" | "browser_evaluate";

/** The hint, with an example that reads each page with `reader`, or none when no reader is allowed. */
export function batchHint(reader: BatchReader | undefined): string {
  const opens =
    "This is the third page you opened one call at a time. When you know the next pages ahead " +
    "(links you saw, URLs that follow a pattern), browser_batch ";
  if (!reader) return `${opens}opens them all in one call: its actions run in order.`;
  const args = reader === "browser_find" ? '{"text": "<what to read>"}' : '{"function": "<what to read>"}';
  return (
    `${opens}opens and reads them all in one call: its actions run in order, and a ${reader} action returns its result on its own line. ` +
    `For example: actions: [{"tool": "browser_navigate", "arguments": {"url": "<page 4>"}}, {"tool": "${reader}", "arguments": ${args}}, {"tool": "browser_navigate", "arguments": {"url": "<page 5>"}}, ...].`
  );
}

export class BatchHints {
  /** Successful navigations since the last batch, per client session. */
  private readonly counts = new Map<string, number>();
  /** The sessions that got the hint. */
  private readonly given = new Set<string>();

  /**
   * The hint for this call's result, or undefined. A batch, failed or not, starts the count over;
   * a navigation counts when it worked. `reader` is asked only when the hint is due.
   */
  after(session: string, tool: string, ok: boolean, reader: () => BatchReader | undefined): string | undefined {
    if (this.given.has(session)) return undefined;
    if (tool === "browser_batch") {
      this.counts.delete(session);
      return undefined;
    }
    if (tool !== "browser_navigate" || !ok) return undefined;
    const n = (this.counts.get(session) ?? 0) + 1;
    if (n < BATCH_HINT_AFTER) {
      this.counts.set(session, n);
      return undefined;
    }
    this.counts.delete(session);
    this.given.add(session);
    return batchHint(reader());
  }

  /** A client session ended. */
  forget(session: string): void {
    this.counts.delete(session);
    this.given.delete(session);
  }
}
