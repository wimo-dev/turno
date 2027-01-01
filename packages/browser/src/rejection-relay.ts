import type { UpstreamContext } from "./upstream.js";
import { isWorkerReportRace } from "./worker-report-race.js";

/**
 * Upstream's per-session `Context` (the Playwright MCP code bundled in patchright-core) puts a
 * listener of its own on the process's `unhandledRejection` when it is made, and takes it off in
 * `dispose`: it reports each rejection in its session's next result. A server with one backend per
 * session (`"sharing": "tabs"`, the background server's sessions) had one listener per session it
 * still kept, so past ten sessions Node printed a MaxListenersExceededWarning.
 *
 * `relayRejections` moves a context's listener onto one process listener that hands each rejection
 * to every context it holds, as the process did.
 *
 * The one rejection it drops, with a line on stderr, is patchright's failed report of a service
 * worker that already had a dispatcher (`worker-report-race.ts`): handed on, it would turn a
 * session's next result into an error. The process listener stays once it is on, because upstream
 * takes a context off before it closes that context's browser, and that close is where the
 * rejection is raised: with no listener Node would end the process. With no context left and no
 * other listener (an embedding app's own, for one), any other rejection goes to Node's own
 * `--unhandled-rejections` mode: in warn and none Node has already warned or stayed silent, so the
 * relay leaves it there and stays on; in any other mode the relay comes off and rejects it again,
 * so Node throws it as it would have with no relay (in strict, an `uncaughtException` listener that
 * keeps the process running can see it twice). With another listener, that listener decides.
 */
const handlers = new Set<(reason: unknown) => void>();
let installed = false;

const relay = (reason: unknown): void => {
  if (isWorkerReportRace(reason)) {
    process.stderr.write(
      "turno-browser-mcp: dropped patchright's Assertion error in reportServiceWorker (the worker already had a dispatcher; its serviceworker event is lost)\n",
    );
    return;
  }
  if (handlers.size) {
    for (const handler of handlers) handler(reason);
    return;
  }
  if (process.listenerCount("unhandledRejection") > 1) return;
  // In warn and none modes Node has already printed or ignored it, listener or not.
  const mode = rejectionsMode();
  if (mode === "warn" || mode === "none") return;
  // Alone with no context: give the rejection back to Node, which treats it by its own
  // --unhandled-rejections mode (by default: the same message, exit code 1).
  process.off("unhandledRejection", relay);
  installed = false;
  void Promise.reject(reason);
};

/** Node's --unhandled-rejections mode; the command line wins over NODE_OPTIONS. */
function rejectionsMode(): string {
  const flags = [...(process.env.NODE_OPTIONS?.split(/\s+/) ?? []), ...process.execArgv];
  let mode = "throw";
  for (let i = 0; i < flags.length; i++) {
    const match = /^--unhandled-rejections(?:=(.*))?$/.exec(flags[i] ?? "");
    if (match) mode = match[1] ?? flags[++i] ?? mode;
  }
  return mode;
}

export function relayRejections(context: UpstreamContext): void {
  const own = context._onUnhandledRejection;
  if (typeof own !== "function" || handlers.has(own)) return;
  process.off("unhandledRejection", own);
  if (!installed) {
    process.on("unhandledRejection", relay);
    installed = true;
  }
  handlers.add(own);
  const dispose = context.dispose.bind(context);
  context.dispose = async () => {
    handlers.delete(own);
    await dispose();
  };
}
