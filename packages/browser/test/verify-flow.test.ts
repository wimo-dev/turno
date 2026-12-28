import { expect, it, vi } from "vitest";
import type { Flow, FlowStep } from "../src/flows.js";
import { savedVerificationSteps, verifyOnPage, verifySavedFlow } from "../src/verify-flow.js";

function flow(steps: FlowStep[]): Flow {
  return { version: 1, identity: "work", name: "check", created: "", updated: "", params: [], steps };
}

it("reads a saved target and marks missing targets and actions separately", async () => {
  const url = "https://example.test/page";
  const saved = flow([
    { tool: "browser_navigate", args: { url } },
    { tool: "browser_read", args: {}, targets: { target: { locators: [{ kind: "css", selector: "#present" }] } } },
    { tool: "browser_read", args: {}, targets: { target: { locators: [{ kind: "css", selector: "#gone" }] } } },
    { tool: "browser_click", args: { target: "#present" } },
    { tool: "browser_login", args: {} },
    { tool: "browser_type", args: { text: "example" } },
    { tool: "browser_snapshot", args: {} },
  ]);
  const page = {
    goto: vi.fn(async () => ({ ok: () => true })),
    url: () => url,
    locator: vi.fn((selector: string) => ({
      count: async () => (selector === "#present" ? 1 : 0),
      isVisible: async () => true,
    })),
    ariaSnapshot: vi.fn(async () => ""),
    click: vi.fn(),
  };
  const report = await verifyOnPage(
    page as unknown as Parameters<typeof verifyOnPage>[0],
    saved,
    savedVerificationSteps(saved),
    Date.now() + 1_000,
  );
  expect(report.map(({ status }) => status)).toEqual([
    "verified",
    "verified",
    "missing",
    "unverified",
    "unverified",
    "unverified",
    "unverified",
  ]);
  expect(page.goto).toHaveBeenCalledTimes(1);
  expect(page.ariaSnapshot).toHaveBeenCalledTimes(1);
  expect(page.click).not.toHaveBeenCalled();
});

it("marks steps when a verification browser is unavailable", async () => {
  const saved = flow([{ tool: "browser_navigate", args: { url: "https://example.test/" } }]);
  expect(await verifySavedFlow(saved, undefined)).toEqual([
    { number: 1, tool: "browser_navigate", status: "unverified", reason: "No verification browser available." },
  ]);
});

it("skips recorded destinations that the verification page has never reached", async () => {
  const start = "https://example.test/start";
  const saved = flow([
    { tool: "browser_navigate", args: { url: start } },
    { tool: "browser_click", args: {} },
    { tool: "browser_navigate", args: { url: "https://example.test/logout" } },
    { tool: "browser_snapshot", args: {} },
    { tool: "browser_navigate", args: { url: "https://example.test/delete" } },
    { tool: "browser_navigate", args: { url: start } },
  ]);
  const goto = vi.fn(async () => ({ ok: () => true }));
  const snapshot = vi.fn();
  const page = { goto, url: () => start, ariaSnapshot: snapshot } as unknown as Parameters<typeof verifyOnPage>[0];
  const report = await verifyOnPage(page, saved, savedVerificationSteps(saved), Date.now() + 1_000);
  expect(goto.mock.calls).toHaveLength(2);
  expect(goto).toHaveBeenNthCalledWith(1, start, expect.anything());
  expect(goto).toHaveBeenNthCalledWith(2, start, expect.anything());
  expect(report[2]).toMatchObject({ status: "unverified", reason: "Not checked: navigation." });
  expect(report[4]).toMatchObject({ status: "unverified", reason: "Not checked: navigation." });
  expect(snapshot).not.toHaveBeenCalled();
});

it.each([
  ["https://example.test/home", true],
  ["https://other.test/home", false],
])("only revisits a reached page on the start origin (%s)", async (home, allowed) => {
  const start = "https://example.test/";
  const saved = flow([
    { tool: "browser_navigate", args: { url: start } },
    { tool: "browser_navigate", args: { url: home } },
  ]);
  const goto = vi.fn(async () => ({ ok: () => true }));
  const page = { goto, url: () => home } as unknown as Parameters<typeof verifyOnPage>[0];
  const report = await verifyOnPage(page, saved, savedVerificationSteps(saved), Date.now() + 1_000);
  expect(goto).toHaveBeenCalledTimes(allowed ? 2 : 1);
  if (allowed) expect(goto).toHaveBeenNthCalledWith(2, home, expect.anything());
  expect(report[1]?.status).toBe(allowed ? "verified" : "unverified");
});

it("checks a wait and invokes extraction once using its saved instruction", async () => {
  const url = "https://example.test/page";
  const saved = flow([
    { tool: "browser_navigate", args: { url } },
    { tool: "browser_wait_for", args: { text: "Ready" } },
    { tool: "browser_extract", args: { instruction: "read the heading" } },
  ]);
  const waitFor = vi.fn(async () => {});
  const page = {
    goto: vi.fn(async () => ({ ok: () => true })),
    url: () => url,
    getByText: vi.fn(() => ({ first: () => ({ waitFor }) })),
  } as unknown as Parameters<typeof verifyOnPage>[0];
  const extract = vi.fn(async () => "missing" as const);
  const report = await verifyOnPage(page, saved, savedVerificationSteps(saved), Date.now() + 1_000, undefined, extract);
  expect(report.map(({ status }) => status)).toEqual(["verified", "verified", "missing"]);
  expect(page.getByText).toHaveBeenCalledExactlyOnceWith("Ready");
  expect(waitFor).toHaveBeenCalledExactlyOnceWith({ state: "visible", timeout: expect.any(Number) });
  expect(extract).toHaveBeenCalledExactlyOnceWith(page, { instruction: "read the heading" }, expect.any(AbortSignal));
});
