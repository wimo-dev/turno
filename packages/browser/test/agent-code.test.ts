import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { AgentCode, codeUrlRefusal } from "../src/agent-code.js";

type FakeFrame = { url: string; answer: "origin" | "busy" | "gone" };

/** One context that only takes listeners, shared by the fake pages, as tabs of one browser are. */
const context = { on: () => context };

/**
 * A page in that context with these frames: one answers with its URL's origin (about:blank
 * with `https://opener.example`), one never answers, one goes away while it is read.
 */
function page(frames: FakeFrame[] = []): Page {
  return {
    context: () => context,
    frames: () =>
      frames.map((f) => ({
        url: () => f.url,
        isDetached: () => f.answer === "gone",
        evaluate: () =>
          f.answer === "busy"
            ? new Promise(() => {})
            : f.answer === "gone"
              ? Promise.reject(new Error("Frame was detached"))
              : Promise.resolve(f.url.startsWith("about:") ? "https://opener.example" : new URL(f.url).origin),
      })),
    isClosed: () => false,
    url: () => frames[0]?.url ?? "about:blank",
  } as unknown as Page;
}

describe("codeUrlRefusal", () => {
  it("refuses a URL that runs code at any depth, however the scheme is written, with or without a policy", () => {
    for (const scriptsOff of [false, true]) {
      for (const url of [
        "javascript:void 0",
        " JAVASCRIPT:void 0",
        "java\nscript:void 0",
        "\u0001javascript:1",
        "vbscript:x",
      ])
        expect(codeUrlRefusal("browser_navigate", { url }, scriptsOff), JSON.stringify(url)).toMatch(/does not open a/);
      expect(
        codeUrlRefusal(
          "browser_batch",
          { actions: [{ tool: "browser_navigate", arguments: { url: "javascript:1" } }] },
          scriptsOff,
        ),
      ).toMatch(/javascript: URL/);
      expect(
        codeUrlRefusal("browser_tabs", { action: "new", url: "blob:https://example.com/0f6c" }, scriptsOff),
      ).toMatch(/blob: URL/);
    }
  });

  const documents = [
    "data:text/html,<p>hi</p>",
    " DATA:Text/HTML;base64,PHA+",
    "data:image/svg+xml,<svg onload=1>",
    "data:application/xhtml+xml,<p/>",
    "data:text/xml,<a/>",
    "data:text/html",
  ];

  it("opens a data: document without a policy: its origin is opaque", () => {
    for (const url of documents)
      expect(codeUrlRefusal("browser_navigate", { url }, false), JSON.stringify(url)).toBeUndefined();
  });

  it("refuses a data: document when the policy turns the script tools off, and lets pages and inert data through", () => {
    for (const url of documents)
      expect(codeUrlRefusal("browser_navigate", { url }, true), JSON.stringify(url)).toMatch(
        /data: URL that shows a document for this identity: its policy turns the script tools off/,
      );
    for (const url of [
      "data:text/plain,hello",
      "data:,hello",
      "data:image/png;base64,iVBORw0KGgo=",
      "data:application/json,{}",
      "https://example.com/data:text/html,x",
      "/path?u=javascript:x",
      "about:blank",
    ])
      expect(codeUrlRefusal("browser_navigate", { url }, true), JSON.stringify(url)).toBeUndefined();
  });

  it("leaves a batch check's expect.url and browser_request_human's until.url alone: they match the page's URL and open nothing", () => {
    const step = (expectUrl: string, url = "https://example.com/") => ({
      actions: [{ tool: "browser_navigate", arguments: { url }, expect: { url: expectUrl } }],
    });
    expect(codeUrlRefusal("browser_batch", step("javascript:"), true)).toBeUndefined();
    expect(codeUrlRefusal("browser_batch", step("data:", "javascript:1"), true)).toMatch(/javascript: URL/);
    expect(codeUrlRefusal("browser_request_human", { reason: "x", until: { url: "blob:*" } }, true)).toBeUndefined();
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
    await code.scriptRuns("browser_run_code_unsafe", undefined);
    expect(await code.refusal(page(), "browser_login", "a")).toMatch(/browser_run_code_unsafe ran/);
  });
});

describe("AgentCode origins", () => {
  const signIn = (url = "https://login.example") => page([{ url, answer: "origin" }]);

  it("counts a frame that does not answer by its URL's origin, not as every origin", async () => {
    const code = new AgentCode();
    await code.scriptRuns("browser_evaluate", page([{ url: "https://app.example/", answer: "busy" }]));
    expect(await code.refusal(signIn(), "browser_login", "a")).toBeUndefined();
    expect(await code.refusal(signIn("https://app.example/in"), "browser_login", "a")).toMatch(
      /ran on https:\/\/app\.example\./,
    );
  });

  it("refuses nothing for a slow frame while no origin is noted, and reads no frame", async () => {
    const code = new AgentCode();
    const started = Date.now();
    expect(await code.refusal(page([{ url: "about:blank", answer: "busy" }]), "browser_login", "a")).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("counts every origin for a frame with no URL of its own that does not answer, or that goes away", async () => {
    for (const frame of [
      { url: "about:blank", answer: "busy" },
      { url: "https://app.example/", answer: "gone" },
    ] as const) {
      const code = new AgentCode();
      await code.scriptRuns("browser_evaluate", page([{ url: "https://app.example/", answer: "origin" }, frame]));
      expect(await code.refusal(signIn(), "browser_login", "a"), frame.answer).toMatch(/so every origin counts/);
    }
  });

  it("says the refusal lasts while the server runs, what a persistent profile keeps after a restart, what the person does in their own Chrome, and that the policy is what protects", async () => {
    const code = new AgentCode();
    await code.scriptRuns("browser_evaluate", signIn());
    const policy =
      /What protects the vault's values from the agent's scripts is an identity policy that turns the script tools off/;
    const profile = await code.refusal(signIn(), "browser_login", "a");
    expect(profile).toMatch(
      /while this server runs.*With an identity that has a persistent profile, something a script left installed for a site, such as a service worker, can stay active after the browser restarts/,
    );
    expect(profile).toMatch(policy);
    code.userBrowser = true;
    const own = await code.refusal(signIn(), "browser_login", "a");
    expect(own).toMatch(/while this server runs.*closes this site's tabs or restarts Chrome/);
    expect(own).toMatch(policy);
  });
});
