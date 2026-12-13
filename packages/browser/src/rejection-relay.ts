import type { UpstreamContext } from "./upstream.js";

/**
 * Upstream's per-session `Context` (the Playwright MCP code bundled in patchright-core) puts a
 * listener of its own on the process's `unhandledRejection` when it is made, and takes it off in
 * `dispose`: it reports each rejection in its session's next result. A server with one backend per
 * session (`"sharing": "tabs"`, the background server's sessions) had one listener per session it
 * still kept, so past ten sessions Node printed a MaxListenersExceededWarning.
 *
 * `relayRejections` moves a context's listener onto one process listener that hands each rejection
 * to every context it holds, as the process did; the process listener goes with the last context,
 * so a process with none keeps Node's default for an unhandled rejection.
 */
const handlers = new Set<(reason: unknown) => void>();

const relay = (reason: unknown): void => {
  for (const handler of handlers) handler(reason);
};

export function relayRejections(context: UpstreamContext): void {
  const own = context._onUnhandledRejection;
  if (typeof own !== "function" || handlers.has(own)) return;
  process.off("unhandledRejection", own);
  if (!handlers.size) process.on("unhandledRejection", relay);
  handlers.add(own);
  const dispose = context.dispose.bind(context);
  context.dispose = async () => {
    handlers.delete(own);
    if (!handlers.size) process.off("unhandledRejection", relay);
    await dispose();
  };
}
