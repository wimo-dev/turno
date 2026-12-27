import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearHealth,
  gateState,
  healthDue,
  healthPath,
  needsAuthMessage,
  readHealth,
  runHealthCheck,
  sameSiteFrame,
  writeHealth,
} from "../src/health.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";
import { slashes } from "./helpers/programs.js";

/**
 * Session health: a URL plus a text or selector that only a signed-in page shows. The check
 * runs in the identity's own browser; a page without the proof marks the identity NEEDS_AUTH.
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const NOW = new Date("2026-11-17T16:00:00.000Z");

class TimeoutError extends Error {
  override name = "TimeoutError";
}

/**
 * A browser context whose single page "shows" the given texts and selectors at a URL; `frame`
 * shows its own in an iframe, present from the start or attached once the page is loaded.
 */
function fakeContext(opts: {
  texts?: string[];
  selectors?: string[];
  gotoError?: Error;
  frame?: { texts: string[]; late?: boolean; url?: string };
}) {
  const log: string[] = [];
  const locator = (found: boolean, what: string) => ({
    first: () => locator(found, what),
    filter: () => locator(found, what),
    and: () => locator(found, what),
    waitFor: async (o: { state?: string; timeout?: number }) => {
      log.push(`wait ${what} ${o.state}`);
      if (found) return;
      // As Playwright does: a locator that never matches fails once its timeout runs out.
      await new Promise((r) => setTimeout(r, o.timeout));
      throw new TimeoutError(`Timeout ${o.timeout}ms exceeded`);
    },
  });
  let at = "about:blank";
  const frameOf = (name: string, texts: string[], selectors: string[], url: () => string) => ({
    getByText: (text: string | RegExp) =>
      locator(typeof text === "string" ? texts.includes(text) : texts.some((t) => text.test(t)), `${name}text:${text}`),
    locator: (sel: string) => locator(selectors.includes(sel), `${name}sel:${sel}`),
    url,
  });
  const main = frameOf("", opts.texts ?? [], opts.selectors ?? [], () => at);
  const child = opts.frame
    ? frameOf("iframe ", opts.frame.texts, [], () => opts.frame?.url ?? "https://inbox.example.com/frame")
    : undefined;
  const listeners = new Set<(f: typeof main) => void>();
  const context = {
    async newPage() {
      log.push("newPage");
      return {
        async goto(url: string, o: { waitUntil?: string }) {
          log.push(`goto ${url} ${o.waitUntil}`);
          if (opts.gotoError) throw opts.gotoError;
          at = url;
          if (child && opts.frame?.late)
            setImmediate(() => {
              for (const l of listeners) l(child);
            });
          return null;
        },
        mainFrame: () => main,
        frames: () => (child && !opts.frame?.late ? [main, child] : [main]),
        on: (_event: "frameattached", l: (f: typeof main) => void) => listeners.add(l),
        off: (_event: "frameattached", l: (f: typeof main) => void) => listeners.delete(l),
        async close() {
          log.push("close");
        },
      };
    },
  };
  return { context, log, listeners };
}

describe("runHealthCheck", () => {
  it("is ok when the signed-in text shows, and closes its page", async () => {
    const { context, log } = fakeContext({ texts: ["Inbox"] });
    const r = await runHealthCheck(context, { url: "https://mail.example.com/", text: "Inbox" }, { now: () => NOW });
    expect(r).toEqual({ status: "ok", url: "https://mail.example.com/", checkedAt: NOW.toISOString() });
    expect(log).toEqual([
      "newPage",
      "goto https://mail.example.com/ domcontentloaded",
      "wait text:Inbox visible",
      // The second way: a visible element whose whole text is the words.
      "wait text:/^\\s*Inbox\\s*$/i visible",
      "close",
    ]);
  });

  it("marks NEEDS_AUTH when the text or the selector is missing", async () => {
    const { context } = fakeContext({ texts: ["Inbox"] });
    expect(
      await runHealthCheck(
        context,
        { url: "https://mail.example.com/", text: "Inbox", selector: "#avatar" },
        { now: () => NOW, waitMs: 50 },
      ),
    ).toEqual({
      status: "needs_auth",
      url: "https://mail.example.com/",
      checkedAt: NOW.toISOString(),
      detail: "no element matched #avatar",
    });
    const missing = await runHealthCheck(
      fakeContext({}).context,
      { url: "https://mail.example.com/", text: "Inbox" },
      { now: () => NOW, waitMs: 50 },
    );
    expect(missing).toMatchObject({ status: "needs_auth", detail: 'the page did not show "Inbox"' });
  });

  it("finds the proof in an iframe of the page, one there from the start or one attached after the load", async () => {
    const check = { url: "https://app.example.com/", text: "Inbox" };
    for (const late of [false, true]) {
      const { context, log, listeners } = fakeContext({ frame: { texts: ["Inbox"], late } });
      const r = await runHealthCheck(context, check, { now: () => NOW, waitMs: 2_000 });
      expect(r, `late: ${late}`).toEqual({ status: "ok", url: check.url, checkedAt: NOW.toISOString() });
      expect(log).toContain("wait iframe text:Inbox visible");
      // It stops watching for frames once it has its answer.
      expect(listeners.size).toBe(0);
    }
    // In no frame: NEEDS_AUTH, once the wait runs out.
    const { context } = fakeContext({ frame: { texts: ["Sign in"] } });
    expect(await runHealthCheck(context, check, { now: () => NOW, waitMs: 50 })).toMatchObject({
      status: "needs_auth",
      detail: 'the page did not show "Inbox"',
    });
  });

  it("takes no proof from a frame of another site, such as a widget with its own account", async () => {
    for (const url of ["https://chat.example.net/widget", "https://example.com.evil.test/"]) {
      const { context } = fakeContext({ frame: { texts: ["Inbox"], url } });
      const r = await runHealthCheck(
        context,
        { url: "https://app.example.com/", text: "Inbox" },
        { now: () => NOW, waitMs: 50 },
      );
      expect(r, url).toMatchObject({ status: "needs_auth", detail: 'the page did not show "Inbox"' });
    }
    expect(sameSiteFrame("https://inbox.example.com/x", "https://www.example.com/")).toBe(true);
    expect(sameSiteFrame("https://inbox.example.com/x", "https://example.com/")).toBe(true);
    expect(sameSiteFrame("https://a.example.co.uk/", "https://b.example.co.uk/")).toBe(true);
    expect(sameSiteFrame("https://evil.co.uk/", "https://bank.co.uk/")).toBe(false);
    expect(sameSiteFrame("https://evil.github.io/", "https://me.github.io/")).toBe(false);
    // Shared hosting the public suffix list names: each tenant is its own site.
    expect(sameSiteFrame("https://evil.onrender.com/", "https://me.onrender.com/")).toBe(false);
    expect(sameSiteFrame("https://evil.fly.dev/", "https://me.fly.dev/")).toBe(false);
    expect(sameSiteFrame("https://shop.example.com.br/", "https://www.example.com.br/")).toBe(true);
    expect(sameSiteFrame("http://[::1]:8080/", "http://[::1]:8080/x")).toBe(true);
    expect(sameSiteFrame("http://localhost.:8080/", "http://localhost:8080/")).toBe(true); // the host as written, less its dot
    expect(sameSiteFrame("http://localhost:8080/", "http://127.0.0.1:8080/")).toBe(false);
    expect(sameSiteFrame("https://example.com/x", "https://app.example.com/")).toBe(true);
    expect(sameSiteFrame("https://app.example.com/x", "https://app.example.com/")).toBe(true);
    expect(sameSiteFrame("https://notexample.com/", "https://example.com/")).toBe(false);
    expect(sameSiteFrame("about:blank", "https://example.com/")).toBe(false);
  });

  it("says error, not NEEDS_AUTH, when the page cannot load", async () => {
    const { context, log } = fakeContext({
      gotoError: new Error("net::ERR_INTERNET_DISCONNECTED at https://mail.example.com/\nCall log: ..."),
    });
    const r = await runHealthCheck(context, { url: "https://mail.example.com/", text: "Inbox" }, { now: () => NOW });
    expect(r).toEqual({
      status: "error",
      url: "https://mail.example.com/",
      checkedAt: NOW.toISOString(),
      detail: "could not load the page: net::ERR_INTERNET_DISCONNECTED at https://mail.example.com/",
    });
    expect(log.at(-1)).toBe("close");
  });
});

describe("a browser that waits for a sign-in", () => {
  it("stays closed within the hold, checks again after it, and opens once the check is turned off", () => {
    const now = 1_000_000_000_000;
    const gate = (age: number) => ({
      status: "needs_auth" as const,
      url: "https://mail.example.com/",
      checkedAt: new Date(now - age).toISOString(),
    });
    expect(gateState(undefined, true, now)).toBe("open");
    expect(gateState(gate(10_000), true, now)).toBe("closed");
    expect(gateState(gate(61_000), true, now)).toBe("recheck");
    // `--health off`, or the check removed, while it waits: nothing to wait for.
    expect(gateState(gate(10_000), false, now)).toBe("open");
    expect(gateState(gate(61_000), false, now)).toBe("open");
  });
});

describe("health record", () => {
  const check = { url: "https://mail.example.com/", text: "Inbox" };

  it("is stored per identity and cleared after a login", () => {
    expect(readHealth("work", sb.env)).toBeUndefined();
    writeHealth("work", sb.env, { status: "needs_auth", url: check.url, checkedAt: NOW.toISOString(), detail: "x" });
    expect(slashes(healthPath("work", sb.env))).toMatch(/state\/turno\/browser\/identities\/work\/health\.json$/);
    expect(readHealth("work", sb.env)).toMatchObject({ status: "needs_auth" });
    clearHealth("work", sb.env);
    expect(readHealth("work", sb.env)).toBeUndefined();
  });

  it("is due when missing, failed, for another URL, or an ok older than 30 minutes", () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    expect(healthDue(undefined, check, NOW)).toBe(true);
    expect(healthDue({ status: "ok", url: check.url, checkedAt: at(10 * 60_000) }, check, NOW)).toBe(false);
    expect(healthDue({ status: "ok", url: check.url, checkedAt: at(31 * 60_000) }, check, NOW)).toBe(true);
    expect(healthDue({ status: "ok", url: "https://other.example/", checkedAt: at(1000) }, check, NOW)).toBe(true);
    expect(healthDue({ status: "error", url: check.url, checkedAt: at(1000) }, check, NOW)).toBe(true);
    expect(healthDue({ status: "needs_auth", url: check.url, checkedAt: at(1000) }, check, NOW)).toBe(true);
  });

  it("tells the agent exactly what to ask the user", () => {
    expect(
      needsAuthMessage("work", {
        status: "needs_auth",
        url: check.url,
        checkedAt: NOW.toISOString(),
        detail: 'the page did not show "Inbox"',
      }),
    ).toBe(
      `NEEDS_AUTH: browser identity "work" is not signed in: the page did not show "Inbox" at ${check.url} (checked ${NOW.toISOString()}). ` +
        "Ask the user to run `turno-browser login work`, sign in and close the window, then call this tool again.",
    );
  });
});
