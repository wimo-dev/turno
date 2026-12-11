import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { AgentCode, codeUrlRefusal } from "../src/agent-code.js";

/** A page with no frame, in a context that only takes listeners: enough for the route rules. */
function page(): Page {
  const context = { on: () => context };
  return {
    context: () => context,
    frames: () => [],
    isClosed: () => false,
    url: () => "about:blank",
  } as unknown as Page;
}

describe("codeUrlRefusal", () => {
  it("refuses a URL that runs code at any depth, however the scheme is written", () => {
    for (const url of [
      "javascript:void 0",
      " JAVASCRIPT:void 0",
      "java\nscript:void 0",
      "\u0001javascript:1",
      "vbscript:x",
    ])
      expect(codeUrlRefusal("browser_navigate", { url }, false), JSON.stringify(url)).toMatch(/does not open a/);
    expect(
      codeUrlRefusal(
        "browser_batch",
        { actions: [{ tool: "browser_navigate", arguments: { url: "javascript:1" } }] },
        false,
      ),
    ).toMatch(/javascript: URL/);
  });

  it("refuses a data: URL only when the policy turns scripts off, and lets pages through", () => {
    expect(codeUrlRefusal("browser_navigate", { url: "data:text/html,<p>hi</p>" }, false)).toBeUndefined();
    expect(codeUrlRefusal("browser_navigate", { url: "data:text/html,<p>hi</p>" }, true)).toMatch(/data: URL/);
    for (const url of ["https://example.com/javascript:x", "/path?u=javascript:x", "about:blank"])
      expect(codeUrlRefusal("browser_navigate", { url }, true)).toBeUndefined();
  });
});

describe("AgentCode routes", () => {
  it("counts a route from when it is asked for, per session, until that session removes it", async () => {
    const code = new AgentCode();
    const p = page();
    code.routeAsked("a", "**/login");
    expect(await code.refusal(p, "browser_login", "a")).toMatch(/browser_unroute removes this session's routes/);
    expect(await code.refusal(p, "browser_login", "b")).toMatch(
      /This session has none; another session's routes go only with that session's browser_unroute/,
    );
    code.routeRemoved("b", undefined);
    expect(await code.refusal(p, "browser_login", "a")).toMatch(/route added with browser_route is active/);
    code.routeRemoved("a", "**/login");
    // The page's context was never watched while the route was active.
    expect(await code.refusal(p, "browser_login", "a")).toMatch(/did not watch while a route of the agent was active/);
  });

  it("counts every page once browser_run_code_unsafe ran", async () => {
    const code = new AgentCode();
    code.scriptRuns("browser_run_code_unsafe", undefined);
    expect(await code.refusal(page(), "browser_login", "a")).toMatch(/browser_run_code_unsafe ran/);
  });
});
