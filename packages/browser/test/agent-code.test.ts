import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Page } from "patchright-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentCode, codeUrlRefusal, readScriptOrigins, writeScriptOrigins } from "../src/agent-code.js";
import { STEP_SCRIPT_NOTICE, stepNotice } from "../src/human-step.js";

type FakeFrame = { url: string; answer: "origin" | "busy" | "gone" };

/** One context that only takes listeners, shared by the fake pages, as tabs of one browser are. */
const context = { on: () => context, pages: () => [] };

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
              : Promise.resolve(
                  f.url.startsWith("about:")
                    ? "https://opener.example"
                    : // Chrome gives a chrome: page an origin that Node's URL does not.
                      f.url.startsWith("chrome:")
                      ? `chrome://${new URL(f.url).host}`
                      : new URL(f.url).origin,
                ),
      })),
    isClosed: () => false,
    url: () => frames[0]?.url ?? "about:blank",
  } as unknown as Page;
}

/** A script call that ran and ended on the page it was checked on. */
async function ran(code: AgentCode, name: string, p: Page | undefined): Promise<void> {
  await (await code.scriptRuns(name, p)).ended();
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
    await ran(code, "browser_run_code_unsafe", undefined);
    expect(await code.refusal(page(), "browser_login", "a")).toMatch(/browser_run_code_unsafe ran/);
    expect(code.serverCodeRefusal("browser_request_human")).toMatch(
      /browser_request_human starts no step in this browser: browser_run_code_unsafe ran.*restart the server, or use another identity/,
    );
  });
});

describe("AgentCode origins", () => {
  const signIn = (url = "https://login.example") => page([{ url, answer: "origin" }]);

  it("counts a frame that does not answer by its URL's origin, not as every origin", async () => {
    const code = new AgentCode();
    await ran(code, "browser_evaluate", page([{ url: "https://app.example/", answer: "busy" }]));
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
      await ran(code, "browser_evaluate", page([{ url: "https://app.example/", answer: "origin" }, frame]));
      expect(await code.refusal(signIn(), "browser_login", "a"), frame.answer).toMatch(/so every origin counts/);
    }
  });

  it("refuses a person step once browser_run_code_unsafe ran, also after a frame left every origin counting", async () => {
    const code = new AgentCode();
    const gone = page([
      { url: "https://app.example/", answer: "origin" },
      { url: "https://app.example/", answer: "gone" },
    ]);
    await ran(code, "browser_evaluate", gone);
    expect(await code.refusal(signIn(), "browser_login", "a")).toMatch(/so every origin counts/);
    expect(code.serverCodeRefusal("browser_request_human")).toBeUndefined();
    await ran(code, "browser_run_code_unsafe", undefined);
    expect(code.serverCodeRefusal("browser_request_human")).toMatch(/browser_run_code_unsafe ran/);
    expect(await code.refusal(signIn(), "browser_login", "a")).toMatch(/browser_run_code_unsafe ran/);
  });

  it("tells whether a script of the agent counts on a page, as browser_login reads it", async () => {
    const code = new AgentCode();
    expect(await code.scriptCountsOn(signIn())).toBe(false);
    await ran(code, "browser_evaluate", page([{ url: "https://opener.example/", answer: "origin" }]));
    expect(await code.scriptCountsOn(page([{ url: "https://opener.example/login", answer: "origin" }]))).toBe("ran");
    // An about:blank window the marked page opened counts with its security origin.
    const blank = page([{ url: "about:blank", answer: "origin" }]);
    expect(await code.refusal(blank, "browser_login", "a")).toMatch(/a script of the agent/);
    expect(await code.scriptCountsOn(blank)).toBe("ran");
    expect(await code.scriptCountsOn(signIn())).toBe(false);
    // A script of the agent that still runs may reach any page.
    const running = await code.scriptRuns(
      "browser_evaluate",
      page([{ url: "https://opener.example/", answer: "origin" }]),
    );
    expect(await code.scriptCountsOn(signIn())).toBe("ran");
    await running.ended();
    expect(await code.scriptCountsOn(signIn())).toBe(false);
    // A context first watched after a route of the agent was active counts whole.
    const routed = new AgentCode();
    routed.routeAsked("a", "**/login");
    routed.routeRemoved("a", "**/login");
    expect(await routed.scriptCountsOn(signIn())).toBe("ran");
  });

  it("says the refusal lasts while the server runs, what a persistent profile keeps after a restart, what the person does in their own Chrome, and that the policy is what protects", async () => {
    const code = new AgentCode();
    await ran(code, "browser_evaluate", signIn());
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

describe("AgentCode while a script call runs", () => {
  const signIn = (url = "https://login.example") => page([{ url, answer: "origin" }]);
  const other = () => page([{ url: "https://other.example/", answer: "origin" }]);
  const tabList = () => ({ _setCurrentTab: (_tab: { page: Page } | undefined) => {} });

  it("fills no page until the call ends", async () => {
    const code = new AgentCode();
    const call = await code.scriptRuns("browser_evaluate", other());
    expect(await code.refusal(signIn(), "browser_login", "a")).toMatch(
      /while a script of the agent is still running: what it reaches is known only once it returns/,
    );
    await call.ended();
    await call.ended();
    expect(await code.refusal(signIn(), "browser_login", "a")).toBeUndefined();
  });

  it("counts a tab that becomes the current one while the call collects, and its page again at its end", async () => {
    const code = new AgentCode();
    const tabs = tabList();
    const checked = other();
    const call = await code.scriptRuns("browser_evaluate", checked, tabs);
    // The tab changes there and back before the call ends.
    tabs._setCurrentTab({ page: signIn() });
    tabs._setCurrentTab({ page: checked });
    await call.ended();
    expect(await code.refusal(signIn(), "browser_login", "a")).toMatch(/ran on https:\/\/login\.example\./);
    expect(await code.refusal(signIn("https://other.example"), "browser_login", "a")).toMatch(/ran on https:\/\/other/);
    // Once no script call runs, a tab change counts for nothing.
    tabs._setCurrentTab({ page: signIn("https://later.example") });
    expect(await code.refusal(signIn("https://later.example"), "browser_login", "a")).toBeUndefined();
  });

  it("stops collecting as the call ends, before its last notes are read", async () => {
    const code = new AgentCode();
    const tabs = tabList();
    const call = await code.scriptRuns("browser_evaluate", other(), tabs);
    const ending = call.ended();
    // The agent moves to the sign-in tab while the last notes are being read.
    tabs._setCurrentTab({ page: signIn() });
    await ending;
    expect(await code.refusal(signIn(), "browser_login", "a")).toBeUndefined();
  });

  it("stops collecting once its caller is answered, and names the tab the script still runs in", async () => {
    const code = new AgentCode();
    const tabs = tabList();
    const stuck = page([{ url: "https://stuck.example/x", answer: "origin" }]);
    const call = await code.scriptRuns("browser_evaluate", stuck, tabs);
    call.answered();
    // The agent goes on: to the sign-in tab, and back.
    tabs._setCurrentTab({ page: signIn() });
    expect(await code.refusal(signIn(), "browser_login", "a")).toMatch(
      /its call was already answered .* still runs in the tab at https:\/\/stuck\.example\/x\. Navigating or closing that tab ends it\./,
    );
    await call.ended();
    expect(await code.refusal(signIn(), "browser_login", "a")).toBeUndefined();
    expect(await code.refusal(signIn("https://stuck.example"), "browser_login", "a")).toMatch(/ran on https:\/\/stuck/);
  });

  it("counts a document a page shows meanwhile", async () => {
    const listeners: ((frame: { url(): string }) => void)[] = [];
    const navigating = {
      ...signIn("https://other.example"),
      on: (_event: string, listener: (frame: { url(): string }) => void) => listeners.push(listener),
    };
    const own = { on: () => own, pages: () => [navigating] };
    const p = { ...navigating, context: () => own } as unknown as Page;
    const code = new AgentCode();
    const call = await code.scriptRuns("browser_evaluate", p);
    for (const listener of listeners) listener({ url: () => "https://login.example/" });
    await call.ended();
    expect(await code.refusal(signIn(), "browser_login", "a")).toMatch(/ran on https:\/\/login\.example\./);
    for (const listener of listeners) listener({ url: () => "https://later.example/" });
    expect(await code.refusal(signIn("https://later.example"), "browser_login", "a")).toBeUndefined();
  });
});

describe("AgentCode origins kept on disk", () => {
  const signIn = (url = "https://login.example") => page([{ url, answer: "origin" }]);
  const clear = (origin: string) => `turno-browser clear-site work ${origin}`;
  const dir = () => {
    const d = mkdtempSync(join(tmpdir(), "agent-code-"));
    onTestFinished(() => rmSync(d, { recursive: true, force: true }));
    return join(d, "state", "script-origins.json");
  };

  it("keeps the origins a script reached, and a later server refuses them and names the command", async () => {
    const file = dir();
    const first = new AgentCode();
    first.persistTo(file, clear);
    await ran(first, "browser_evaluate", signIn("https://app.example/x"));
    expect(readScriptOrigins(file)).toEqual(["https://app.example"]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    const later = new AgentCode();
    later.persistTo(file, clear);
    const refused = await later.refusal(signIn("https://app.example/login"), "browser_login", "a");
    expect(refused).toMatch(/ran on https:\/\/app\.example, in this server or an earlier one of this identity/);
    expect(refused).toMatch(/after the browser or this server restarts.*so this identity keeps these origins on disk/);
    expect(refused).toMatch(/turno-browser clear-site work https:\/\/app\.example/);
    expect(await later.refusal(signIn(), "browser_login", "a")).toBeUndefined();
  });

  it("under consent, refuses an isolated script's origin in this server only, until a kept script reaches it", async () => {
    const file = dir();
    const first = new AgentCode();
    first.consent = true;
    first.persistTo(file, clear);
    await ran(first, "browser_evaluate", signIn("https://app.example/x"));
    expect(readScriptOrigins(file)).toEqual([]);
    const refused = await first.refusal(signIn("https://app.example/login"), "browser_login", "a");
    expect(refused).toMatch(/ran on https:\/\/app\.example\. Nothing was filled\. This holds while this server runs/);
    expect(refused).not.toMatch(/clear-site/);
    const later = new AgentCode();
    later.persistTo(file, clear);
    expect(await later.refusal(signIn("https://app.example/login"), "browser_login", "a")).toBeUndefined();
    // A script in the page's own context is kept, consent or not.
    await ran(first, "browser_evaluate_page", signIn("https://app.example/y"));
    expect(readScriptOrigins(file)).toEqual(["https://app.example"]);
  });

  it("does not keep what makes every origin count", async () => {
    const file = dir();
    const code = new AgentCode();
    code.persistTo(file, clear);
    await ran(code, "browser_run_code_unsafe", undefined);
    const all = await code.refusal(signIn(), "browser_login", "a");
    expect(all).toMatch(/browser_run_code_unsafe ran/);
    expect(all).toMatch(/This holds while this server runs.*a later server does not know about it/);
    expect(readScriptOrigins(file)).toEqual([]);
  });

  it("refuses every page, naming the file, when the kept origins cannot be read", async () => {
    const file = dir();
    writeScriptOrigins(file, ["https://app.example"]);
    writeFileSync(file, "{ not json");
    const code = new AgentCode();
    code.persistTo(file, clear);
    expect(await code.refusal(signIn(), "browser_login", "a")).toMatch(
      new RegExp(
        `cannot be read \\(${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not valid JSON\\), so every origin counts`,
      ),
    );
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    writeFileSync(file, JSON.stringify({ sites: [] }));
    expect(() => readScriptOrigins(file)).toThrow(/does not hold/);
  });

  it("counts the kept origins for a person step, and every origin when they cannot be read", async () => {
    const file = dir();
    writeScriptOrigins(file, ["https://app.example"]);
    const code = new AgentCode();
    code.persistTo(file, clear);
    expect(await code.scriptCountsOn(signIn("https://app.example/login"))).toBe("ran");
    expect(await code.scriptCountsOn(signIn())).toBe(false);

    writeFileSync(file, "{ not json");
    const unreadable = new AgentCode();
    unreadable.persistTo(file, clear);
    expect(await unreadable.scriptCountsOn(signIn())).toBe("unknown");
    // An origin a script of this server reached is known: the step says the agent ran scripts there.
    await ran(unreadable, "browser_evaluate", signIn("https://app.example/x"));
    expect(await unreadable.scriptCountsOn(signIn("https://app.example/login"))).toBe("ran");
    expect(await unreadable.scriptCountsOn(signIn())).toBe("unknown");
    expect(stepNotice("unknown")).toMatch(/^Where the agent ran scripts could not be read/);
    expect(stepNotice("ran")).toBe(STEP_SCRIPT_NOTICE);
  });

  it("keeps only http(s) origins, and skips any other entry of the file", async () => {
    const file = dir();
    const code = new AgentCode();
    code.persistTo(file, clear);
    await ran(
      code,
      "browser_evaluate",
      page([
        { url: "chrome://version/", answer: "origin" },
        { url: "https://app.example/x", answer: "origin" },
      ]),
    );
    expect(readScriptOrigins(file)).toEqual(["https://app.example"]);
    // This server still refuses the chrome: page.
    expect(await code.refusal(page([{ url: "chrome://version/", answer: "origin" }]), "browser_login", "a")).toMatch(
      /ran on chrome:\/\/version/,
    );
    writeFileSync(
      file,
      JSON.stringify({ origins: ["chrome://version", "https://app.example/path", 7, "https://b.example"] }),
    );
    expect(readScriptOrigins(file)).toEqual(["https://b.example"]);
    const later = new AgentCode();
    later.persistTo(file, clear);
    expect(await later.refusal(signIn("https://b.example/login"), "browser_login", "a")).toMatch(
      /ran on https:\/\/b\.example, in this server or an earlier one/,
    );
    expect(await later.refusal(signIn(), "browser_login", "a")).toBeUndefined();
  });

  it("says in the refusal when the origins could not be written", async () => {
    const file = dir();
    const code = new AgentCode();
    code.persistTo(file, clear);
    // Once the server has read it, the folder the file goes in turns into a file: the write fails.
    mkdirSync(dirname(dirname(file)), { recursive: true });
    writeFileSync(dirname(file), "");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    onTestFinished(() => stderr.mockRestore());
    await ran(code, "browser_evaluate", signIn("https://app.example/x"));
    expect(String(stderr.mock.calls[0]?.[0])).toMatch(/could not keep the origins/);
    expect(await code.refusal(signIn("https://app.example/login"), "browser_login", "a")).toMatch(
      /could not write them to disk \(.+\), so a later server will not refuse them/,
    );
  });

  it("removes the file once no origin is left", () => {
    const file = dir();
    writeScriptOrigins(file, ["https://b.example", "https://a.example", "https://a.example"]);
    expect(readScriptOrigins(file)).toEqual(["https://a.example", "https://b.example"]);
    writeScriptOrigins(file, []);
    expect(readScriptOrigins(file)).toEqual([]);
  });
});
