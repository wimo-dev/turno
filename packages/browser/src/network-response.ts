import type { UpstreamTab } from "./upstream.js";

/**
 * `browser_network_request` asked for a part of a response (`response-body`, `response-headers`)
 * of a request that has none: upstream then returns an empty result, which reads as a response
 * with nothing in it, and writes no file for `filename`. This says why instead, so the agent can
 * wait for the answer, or knows the request failed. Undefined when the response is there, for any
 * other part, and for an index upstream does not know (upstream reports that one itself).
 */
export async function missingResponse(
  tab: Pick<UpstreamTab, "requests"> | undefined,
  args: Record<string, unknown>,
): Promise<string | undefined> {
  const part = args.part;
  if (part !== "response-body" && part !== "response-headers") return undefined;
  const index = args.index;
  if (!tab || typeof index !== "number" || !Number.isInteger(index) || index < 1) return undefined;
  const request = (await tab.requests())[index - 1];
  if (!request || request.existingResponse()) return undefined;
  const what = `${part === "response-body" ? "body" : "headers"} to ${typeof args.filename === "string" ? "save" : "return"}`;
  const failure = request.failure();
  if (failure)
    return `Request #${index} failed (${failure.errorText}) and got no response, so there is no response ${what}.`;
  return `No response has arrived for request #${index} yet, so there is no response ${what}. Wait for it (browser_wait_for, for what the page shows once it has the answer), then call browser_network_request again: browser_network_requests lists the request with its status once it has one.`;
}
