/**
 * A hint, once per client session, toward `browser_batch` for an agent that opens pages one call
 * at a time: on its third `browser_navigate` since its last batch. An agent that visits a list of
 * pages to read something on each otherwise spends two calls per page (navigate, then a snapshot
 * or a find), each with a model turn; one batch of [navigate, find] pairs does it in one.
 */

/** The navigation, counted since the session's last batch, whose result carries the hint. */
const BATCH_HINT_AFTER = 3;

export const BATCH_HINT =
  "This is the third page you opened one call at a time. When you know the next pages ahead " +
  "(links you saw, URLs that follow a pattern), browser_batch opens and reads them all in one call: " +
  'its actions run in order, and a browser_find or browser_evaluate action returns its result on its own line. For example: actions: [{"tool": "browser_navigate", "arguments": {"url": "<page 4>"}}, {"tool": "browser_find", "arguments": {"text": "<what to read>"}}, {"tool": "browser_navigate", "arguments": {"url": "<page 5>"}}, ...].';

export class BatchHints {
  /** Navigations since the last batch, per client session; absent once the hint was given. */
  private readonly counts = new Map<string, number>();
  private readonly given = new Set<string>();

  /** The hint for this call's result, or undefined. Counts the call either way. */
  after(session: string, tool: string): string | undefined {
    if (this.given.has(session)) return undefined;
    if (tool === "browser_batch") {
      this.counts.delete(session);
      return undefined;
    }
    if (tool !== "browser_navigate") return undefined;
    const n = (this.counts.get(session) ?? 0) + 1;
    if (n < BATCH_HINT_AFTER) {
      this.counts.set(session, n);
      return undefined;
    }
    this.counts.delete(session);
    this.given.add(session);
    return BATCH_HINT;
  }
}
