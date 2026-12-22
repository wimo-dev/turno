import type { UpstreamTab } from "./upstream.js";

/**
 * `browser_network_request` asked for a part of a response (`response-body`, `response-headers`)
 * of a request that has none: upstream then returns an empty result, which reads as a response
 * with nothing in it, and writes no file for `filename`. This says why instead, so the agent can
 * wait for the answer, or knows the request failed. Undefined when the response is there, for any
 * other part, and for an index upstream does not know (upstream reports that one itself).
 */
export async function missingResponse(
  tab: Pick<UpstreamTab, "request" | "requests"> | undefined,
  args: Record<string, unknown>,
): Promise<string | undefined> {
  const part = args.part;
  if (part !== "response-body" && part !== "response-headers") return undefined;
  const index = args.index;
  if (!tab || typeof index !== "number" || !Number.isInteger(index) || index < 1) return undefined;
  const request = await tab.request(index);
  if (!request || request.existingResponse()) return undefined;
  const what = `${part === "response-body" ? "is no response body" : "are no response headers"} to ${typeof args.filename === "string" ? "save" : "return"}`;
  const failure = request.failure();
  if (failure) return `Request #${index} failed (${failure.errorText}) and got no response, so there ${what}.`;
  return `No response has arrived for request #${index} yet, so there ${what}. Wait for it (browser_wait_for, for what the page shows once it has the answer), then call browser_network_request again: browser_network_requests lists the request with its status once it has one.`;
}

/**
 * `browser_network_request` asked for the body of a response it cannot give, where upstream
 * returns an empty result (it drops the error of `text()` and `body()`) or does not answer at all:
 *
 * - a redirect has no body; the request it led to has the next answer;
 * - a body still arriving: upstream's read waits for its end, so the call does not come back
 *   until the server finishes. Finished means the browser context reported the request as
 *   finished or failed (`requestfinished`, `requestfailed`), which `finished` holds;
 * - a body cut off before its end (the request failed after its response came, as when the
 *   connection closes before the length the headers announced): the error says it did not arrive
 *   in full, with the browser's reason;
 * - a body the browser no longer holds (it keeps only a limited amount of response bodies for
 *   the DevTools protocol, so a large one or an older one can be gone): reading it fails.
 *
 * Undefined for every other part, a request without a response (`missingResponse`), and a body
 * that reads.
 */
export async function unreadableBody(
  tab: Pick<UpstreamTab, "request" | "requests"> | undefined,
  args: Record<string, unknown>,
  finished: { has(request: object): boolean },
): Promise<string | undefined> {
  if (args.part !== "response-body") return undefined;
  const index = args.index;
  if (!tab || typeof index !== "number" || !Number.isInteger(index) || index < 1) return undefined;
  const request = await tab.request(index);
  const response = request?.existingResponse();
  if (!request || !response) return undefined;
  const verb = typeof args.filename === "string" ? "save" : "return";
  const status = response.status();
  const next = request.redirectedTo();
  if (next) {
    const at = (await tab.requests(true)).find((entry) => entry.request === next)?.index;
    return `Request #${index} was answered with a redirect (${status}), which has no body, so there is no response body to ${verb}. ${at !== undefined ? `The request it led to is #${at}.` : "The request it led to is not in the list."}`;
  }
  // No body to read for these (upstream's own rule): its empty result is right.
  if (status === 204 || status === 304 || (status >= 100 && status < 200)) return undefined;
  if (!finished.has(request))
    return `The body of the response to request #${index} is still arriving, so there is no response body to ${verb} yet. Wait for the page to have it (browser_wait_for, for what the page shows then), then call browser_network_request again.`;
  // The request failed after its headers: the body was cut off (a connection closed early, a
  // navigation that aborted it), and the browser holds only what came.
  const failure = request.failure()?.errorText;
  if (failure)
    return `The body of the response to request #${index} did not arrive in full (${failure}), so there is no response body to ${verb}.`;
  // Read once here and once more by upstream: only for a finished body that is not a redirect.
  try {
    await response.body();
    return undefined;
  } catch (error) {
    // A 3xx whose body cannot be read and that led to no request the browser reported.
    if (status >= 300 && status < 400)
      return `Request #${index} was answered with a redirect (${status}), which has no body, so there is no response body to ${verb}.`;
    return `The browser no longer holds the body of the response to request #${index} (${(error as Error).message.split("\n")[0]}), so there is no response body to ${verb}. It keeps only a limited amount of response bodies; the page has to request it again.`;
  }
}

const FINISHED = new WeakMap<object, WeakSet<object>>();

/**
 * The requests of a browser context whose response body has ended, or that failed, from the
 * context's `requestfinished` and `requestfailed` events: a response whose request is not in
 * here is still arriving. One set per context, made once, before the first page's requests (it is
 * called as the browser launches), so every backend and view on the context reads the same one.
 */
export function finishedRequests(context: {
  on(event: "requestfinished" | "requestfailed", listener: (request: object) => void): unknown;
}): WeakSet<object> {
  let set = FINISHED.get(context);
  if (!set) {
    const made = new WeakSet<object>();
    const done = (request: object) => made.add(request);
    context.on("requestfinished", done);
    context.on("requestfailed", done);
    FINISHED.set(context, made);
    set = made;
  }
  return set;
}
