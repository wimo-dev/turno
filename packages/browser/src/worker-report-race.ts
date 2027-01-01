/**
 * A rejection patchright raises by itself, with no call of ours on the stack: its report of a
 * service worker fails the dispatcher registry's assert when a request or a console line of that
 * worker already gave it a dispatcher, inside a promise callback that nothing awaits.
 *
 * For an extension's worker, patchright reports it only after asking the worker whether the
 * extension is one of Chrome's own. On a browser that is shutting down the answer is an error,
 * which it reads as "not Chrome's own", so it reports the worker of a closing browser. Every
 * Chrome turno launches runs Chrome's own extensions (the launch drops `--disable-extensions`), so
 * any browser that closes while one of their workers starts can raise it. The same assert can
 * fire on a live browser for the worker of a loaded extension (the side panel's, a person's own):
 * the worker's `serviceworker` event is then lost, which dropping the rejection does not change.
 *
 * Matched by message and by the two frames of that path, so any other assert still surfaces.
 */
export function isWorkerReportRace(reason: unknown): boolean {
  if (!reason || typeof reason !== "object") return false;
  const { message, stack } = reason as { message?: unknown; stack?: unknown };
  return (
    message === "Assertion error" &&
    typeof stack === "string" &&
    stack.includes("registerDispatcher") &&
    stack.includes("reportServiceWorker")
  );
}
