import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "patchright-core";
import { classifyChallenge, classifyPage, type ChallengeFrame, type ChallengePage } from "turno-browser/challenge";
import { describe, expect, it, vi } from "vitest";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { sandbox } from "./helpers/sandbox.js";

const wrapper = "Request unsuccessful. Imperva incident ID: 123";
const puzzle = "I am human. hCaptcha";
const frame = (html: string, url = "https://app.test/"): ChallengeFrame => ({
  url: () => url,
  content: async () => html,
});
function page(html: string, ...children: ChallengeFrame[]): ChallengePage {
  const main = frame(html);
  return { mainFrame: () => main, frames: () => [main, ...children] };
}

describe("classifyPage without a browser", () => {
  it("uses the captcha frame inside a vendor wrapper", async () => {
    const url = "https://widget.test/";
    expect(await classifyPage(page(wrapper, frame(puzzle, url)))).toEqual({
      kind: "captcha",
      markers: ["captcha"],
      frame: url,
    });
  });

  it("keeps the main verdict unless only vendor marks support it", async () => {
    for (const html of ["Welcome", wrapper, wrapper + " Access denied"]) {
      const result = classifyChallenge(html);
      const children = html === wrapper ? [] : [frame(puzzle)];
      expect(await classifyPage(page(html, ...children))).toEqual(result && { ...result, frame: "https://app.test/" });
    }
  });

  it("reads together and clears timers even when a frame never answers", async () => {
    vi.useFakeTimers();
    try {
      const slow = { ...frame(""), content: () => new Promise<string>(() => {}) };
      const pending = classifyPage(page(wrapper, slow, slow, frame(puzzle)), { frameMs: 10 });
      await vi.advanceTimersByTimeAsync(10);
      expect(vi.getTimerCount()).toBe(0);
      expect((await pending)?.kind).toBe("captcha");
      // Frames that answer at once leave no timer behind, with no time passing.
      expect((await classifyPage(page(wrapper, frame(puzzle)), { frameMs: 60_000 }))?.kind).toBe("captcha");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips a detached frame and ranks the remaining children", async () => {
    const detached = {
      ...frame(""),
      content: async () => {
        throw new Error("Detached");
      },
    };
    expect((await classifyPage(page(wrapper, detached, frame(puzzle), frame("Account locked"))))?.kind).toBe("locked");
  });

  it("keeps a vendor block when a child frame only shows a session that ended", async () => {
    const ended = "Your session has expired. Sign in again.";
    // The child must read as a session that ended, or the test would pass on a child that shows nothing.
    expect(classifyChallenge(ended)?.kind).toBe("signed-out");
    expect((await classifyPage(page(wrapper, frame(ended))))?.kind).toBe("block");
  });

  it("keeps a vendor block when a child frame only says its own server is down", async () => {
    const down = "<title>502 Bad Gateway</title><p>Bad Gateway</p>";
    expect(classifyChallenge(down)?.kind).toBe("unavailable");
    expect((await classifyPage(page(wrapper, frame(down))))?.kind).toBe("block");
  });

  it("reads no unavailable site when one of the page's frames asks for input", async () => {
    const outage =
      "<html><head><title>Connection timed out</title></head><body><h1>Connection timed out</h1></body></html>";
    expect((await classifyPage(page(outage, frame("<p>News</p>"))))?.kind).toBe("unavailable");
    // A sign-in form in a frame beside the heading: the page works, whatever its heading says.
    const form = '<form><input name="user"><input type="password" name="pass"></form>';
    expect(await classifyPage(page(outage, frame(form)))).toBeUndefined();
    expect(await classifyPage(page(outage, frame('<div contenteditable="true"></div>')))).toBeUndefined();
    // A field nobody sees (a captcha's hidden response, a not-editable element) is not one.
    const hidden =
      '<textarea name="g-recaptcha-response" style="display: none"></textarea><p contenteditable="false">x</p>';
    expect((await classifyPage(page(outage, frame(hidden))))?.kind).toBe("unavailable");
    // A cookie consent asks nothing typed: boxes to tick, a select, buttons.
    const consent = readFileSync(new URL("./fixtures/challenges/frame-cookie-consent.html", import.meta.url), "utf8");
    expect((await classifyPage(page(outage, frame(consent))))?.kind).toBe("unavailable");
    // A field with a type the browser does not know is a text field.
    expect(await classifyPage(page(outage, frame('<input type="pin">')))).toBeUndefined();
  });

  it("refuses a wait that is not a positive number of milliseconds", async () => {
    for (const frameMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])
      await expect(classifyPage(page(wrapper), { frameMs })).rejects.toThrow(RangeError);
  });

  it("reads the main frame at the page's viewport width, and child frames at 1200", async () => {
    const locked =
      '<div class="hidden xl:block" role="alert">Your account has been locked.</div><input type="password">';
    const at = (width: number | undefined, ...children: ChallengeFrame[]): ChallengePage => ({
      ...page(locked, ...children),
      viewportSize: () => (width === undefined ? null : { width, height: 800 }),
    });
    expect((await classifyPage(at(1280)))?.kind).toBe("locked");
    expect(await classifyPage(at(1024))).toBeUndefined();
    // No viewport of its own (a windowed Chrome), or no such method: 1200.
    expect(await classifyPage(at(undefined))).toBeUndefined();
    expect(await classifyPage(page(locked))).toBeUndefined();
    // A child frame's own width is not known: it stays at 1200 on a wide page.
    const wrapped: ChallengePage = {
      ...page(wrapper, frame(`<div class="hidden xl:block">${puzzle}</div>`)),
      viewportSize: () => ({ width: 1920, height: 1080 }),
    };
    expect((await classifyPage(wrapped))?.kind).toBe("block");
    for (const width of [0, Number.NaN]) await expect(classifyPage(at(width))).rejects.toThrow(RangeError);
  });

  it("returns undefined when the main frame cannot be read, whatever the children show", async () => {
    const gone = { ...frame(""), content: () => Promise.reject(new Error("Detached")) };
    const input: ChallengePage = { mainFrame: () => gone, frames: () => [gone, frame(puzzle)] };
    expect(await classifyPage(input)).toBeUndefined();
  });

  it("returns undefined when no frame matches", async () => {
    expect(await classifyPage(page("Home", frame("Menu")))).toBeUndefined();
  });

  it("reads only the first twenty children and keeps populated inline frames", async () => {
    const extra = vi.fn(async () => "Account locked");
    const children = Array.from({ length: 19 }, () => frame("", "about:blank"));
    const input = page(wrapper, ...children, frame(puzzle, "about:srcdoc"), { ...frame(""), content: extra });
    expect((await classifyPage(input))?.kind).toBe("captcha");
    expect(extra).not.toHaveBeenCalled();
  });
});

describe("turno-browser/challenge as a package", () => {
  it("loads the built detector without server dependencies", () => {
    const dir = mkdtempSync(join(tmpdir(), "challenge-"));
    try {
      // Each resolved import, as "<specifier>\t<url>": the specifier names a workspace package
      // that pnpm links, whose real path does not carry its name.
      const hook = join(dir, "resolve.mjs");
      const log = join(dir, "resolved");
      const line = 'appendFileSync(new URL("./resolved", import.meta.url), `${specifier}\\t${result.url}\\n`);';
      writeFileSync(
        hook,
        `import { appendFileSync } from "node:fs";
import * as mod from "node:module";
export async function resolve(specifier, context, next) { const result = await next(specifier, context); ${line} return result; }
export function hooks() {
  mod.registerHooks({ resolve(specifier, context, next) { const result = next(specifier, context); ${line} return result; } });
}`,
      );
      const entry = new URL("../dist/challenge.js", import.meta.url).href;
      // registerHooks where Node has it (22.15 and newer); register, deprecated there, before.
      execFileSync(process.execPath, [
        "--no-deprecation",
        "--input-type=module",
        "-e",
        `
import * as mod from "node:module";
const hook = ${JSON.stringify(pathToFileURL(hook).href)};
if (mod.registerHooks) (await import(hook)).hooks();
else mod.register(hook);
const { classifyChallenge } = await import(${JSON.stringify(entry)});
if (classifyChallenge("hCaptcha")?.kind !== "captcha") throw Error("Missing verdict");
`,
      ]);
      const resolved = readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t") as [string, string]);
      const urls = resolved.map(([, url]) => url);
      expect(urls).toContain(entry);
      expect(urls).toContain(new URL("./detectors.js", entry).href);
      const server = /^(?:patchright-core|@modelcontextprotocol\/sdk|turno-core)(?:\/|$)/;
      for (const [specifier, url] of resolved) {
        expect(specifier).not.toMatch(server);
        expect(url).not.toMatch(/\/(?:patchright-core|@modelcontextprotocol\/sdk|turno-core|packages\/core)\//);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const asChallengePage = (input: Page): ChallengePage => input;
const reason = chromeUnavailable();
describe.skipIf(reason)(`classifyPage on a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  it("reads a captcha from a frame of another origin", async () => {
    const home = sandbox();
    try {
      const browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
      try {
        const tab = await browser.newPage();
        const widget = "https://widget.test/";
        await tab.route("**/*", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: route.request().url() === widget ? puzzle : `<p>${wrapper}</p><iframe src="${widget}"></iframe>`,
          }),
        );
        await tab.goto("https://app.test/");
        expect(await classifyPage(asChallengePage(tab))).toMatchObject({ kind: "captcha", frame: widget });
      } finally {
        await browser.close();
      }
    } finally {
      home.cleanup();
    }
  });
});
