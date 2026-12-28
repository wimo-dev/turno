import { type Server, createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type Browser, type Page, chromium } from "patchright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  COVER_COLOR,
  CaptureHolds,
  STRICT_REFUSAL,
  coverCaptures,
  coveredLine,
  coversNow,
  takeCovered,
} from "../src/capture-mask.js";
import { addIdentity } from "../src/identities.js";
import { chromeEnv } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * Screenshots after a secret, against a real Google Chrome on loopback pages: every screenshot
 * covers the fields that hold a password, a one-time code or a hidden (vault) value, and leaves
 * the others as they are; `--strict-captures on` refuses a capture of a tab a secret went into
 * while it shows that origin. Pixels are read back from the PNG. Values are synthetic and never
 * printed.
 */

const reason = chromeUnavailable();
const require_ = createRequire(import.meta.url);
const { PNG } = require_("patchright-core/lib/utilsBundle") as {
  PNG: { sync: { read(b: Buffer): { width: number; height: number; data: Buffer } } };
};

const PASSWORD = "Synthetic-pw-4729";
const CODE = "551902";
const VAULT_USER = "vault.user@example.com";
const DECOY = "plain decoy text";

const FORM = `<style>body { margin: 0; font: 16px sans-serif } input { display: block; margin: 10px; width: 300px; height: 30px; font-size: 20px; background: #fff; color: #000; border: 1px solid #888 }</style>
<input id="user" name="user" autocomplete="username">
<input id="pw" name="password" type="password">
<input id="code" name="code" autocomplete="one-time-code">
<input id="decoy" name="note">
<div id="host"></div>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<input id="inner" type="password" style="display:block;margin:10px;width:300px;height:30px;background:#fff">';</script>`;

type Pixels = { width: number; height: number; data: Buffer };
const rgb = (png: Pixels, x: number, y: number) => {
  const i = (Math.round(y) * png.width + Math.round(x)) * 4;
  return [png.data[i]!, png.data[i + 1]!, png.data[i + 2]!];
};
const COVER = [0x2b, 0x2b, 0x2b];
/** Whether the 9 points of a 3x3 grid inside `box` all have the cover's color. */
const coveredIn = (png: Pixels, box: { x: number; y: number; width: number; height: number }) =>
  [0.2, 0.5, 0.8].every((fx) =>
    [0.25, 0.5, 0.75].every((fy) => {
      const c = rgb(png, box.x + box.width * fx, box.y + box.height * fy);
      return c.every((v, i) => Math.abs(v - COVER[i]!) <= 2);
    }),
  );

/** A page server on 127.0.0.1; `localhost` on the same port is another origin. */
async function site(): Promise<{ url: string; other: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url?.startsWith("/login"))
      res.end(`<title>Sign in</title><form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username" style="width:300px;height:30px"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password" style="width:300px;height:30px"></label>
        <button>Sign in</button></form>`);
    else if (req.url?.startsWith("/typed"))
      res.end(`<title>Typed</title>${FORM}<script>
        document.getElementById("pw").value = ${JSON.stringify(PASSWORD)};
        document.getElementById("code").value = ${JSON.stringify(CODE)};
        document.getElementById("decoy").value = ${JSON.stringify(DECOY)};</script>`);
    else res.end(`<title>Elsewhere</title><p>Another page</p>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    other: `http://localhost:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe.skipIf(reason !== undefined)(
  reason ? `capture covering on real Chrome (skipped: ${reason})` : "capture covering on real Chrome",
  () => {
    let home: Sandbox;
    let browser: Browser;
    let web: Awaited<ReturnType<typeof site>>;
    beforeAll(async () => {
      home = sandbox();
      browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
      web = await site();
    });
    afterAll(async () => {
      await browser?.close();
      await web?.close();
      home?.cleanup();
    });

    const filled = async (): Promise<Page> => {
      const page = await browser.newPage({ viewport: { width: 600, height: 500 } });
      await page.goto(`${web.url}/blank`);
      await page.setContent(FORM);
      await page.fill("#user", VAULT_USER);
      await page.fill("#pw", PASSWORD);
      await page.fill("#code", CODE);
      await page.fill("#decoy", DECOY);
      await page.locator("#inner").fill(PASSWORD);
      return page;
    };
    const boxOf = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;

    it("covers the password, one-time code, vault and shadow root fields, and leaves the others", async () => {
      const page = await filled();
      onTestFinished(() => page.close());
      coverCaptures(page, { check: () => {}, hides: (v) => v === VAULT_USER });
      const png = PNG.sync.read(await page.screenshot());
      for (const sel of ["#user", "#pw", "#code", "#inner"])
        expect(coveredIn(png, await boxOf(page, sel)), sel).toBe(true);
      expect(coveredIn(png, await boxOf(page, "#decoy"))).toBe(false);
      const kinds = takeCovered(page);
      expect([...(kinds ?? [])].sort()).toEqual(["hidden value", "one-time code", "password", "password"]);
      expect(takeCovered(page)).toBeUndefined();
      expect(coveredLine(kinds!)).toBe(
        "The image covers 4 fields that hold a password, a one-time code or a value turno hides from results, so their values do not show.",
      );
      // The cover is drawn only for the shot: the page shows the fields as they are after it.
      const after = PNG.sync.read(await page.screenshot({ mask: [] }));
      expect(after.width).toBe(png.width);
      expect(await page.locator("x-pw-glass").count()).toBe(0);
    });

    it("covers an element screenshot of a field, and a full-page shot", async () => {
      const page = await filled();
      onTestFinished(() => page.close());
      coverCaptures(page, { check: () => {}, hides: () => false });
      const shot = PNG.sync.read(await page.locator("#pw").screenshot());
      expect(coveredIn(shot, { x: 0, y: 0, width: shot.width, height: shot.height })).toBe(true);
      const decoy = PNG.sync.read(await page.locator("#decoy").screenshot());
      expect(coveredIn(decoy, { x: 0, y: 0, width: decoy.width, height: decoy.height })).toBe(false);
      const full = PNG.sync.read(await page.screenshot({ fullPage: true }));
      expect(coveredIn(full, await boxOf(page, "#code"))).toBe(true);
      // The vault-like username is not a hidden value here: left as it is.
      expect(coveredIn(full, await boxOf(page, "#user"))).toBe(false);
    });

    it("covers a field in a child frame, and says when there is nothing to cover", async () => {
      const page = await browser.newPage({ viewport: { width: 600, height: 500 } });
      onTestFinished(() => page.close());
      await page.goto(`${web.url}/blank`);
      await page.setContent(
        `<style>body{margin:0}</style><iframe id="f" style="width:400px;height:200px;border:0" src="${web.url}/blank"></iframe>`,
      );
      const frame = page.frames()[1]!;
      await frame.waitForLoadState();
      await frame.evaluate(() => {
        document.body.innerHTML =
          '<input id="fpw" type="password" style="display:block;margin:10px;width:300px;height:30px;background:#fff">';
      });
      coverCaptures(page, { check: () => {}, hides: () => false });
      expect(await coversNow(page)).toBe(false);
      await page.screenshot();
      expect(takeCovered(page)).toBeUndefined();
      await frame.fill("#fpw", PASSWORD);
      expect(await coversNow(page)).toBe(true);
      const png = PNG.sync.read(await page.screenshot());
      const inner = (await frame.locator("#fpw").boundingBox())!;
      expect(coveredIn(png, inner)).toBe(true);
    });

    it("leaves a page that was never registered as it is", async () => {
      const page = await filled();
      onTestFinished(() => page.close());
      const png = PNG.sync.read(await page.screenshot());
      expect(coveredIn(png, await boxOf(page, "#pw"))).toBe(false);
      expect(await coversNow(page)).toBe(false);
    });

    it("strict: refuses screenshots and PDFs of a held tab until it shows another origin", async () => {
      const page = await browser.newPage({ viewport: { width: 600, height: 500 } });
      onTestFinished(() => page.close());
      await page.goto(`${web.url}/login`);
      const holds = new CaptureHolds();
      coverCaptures(page, {
        check: (p) => {
          if (holds.holds(p)) throw new Error(STRICT_REFUSAL);
        },
        hides: () => false,
      });
      expect((await page.screenshot()).length).toBeGreaterThan(0);
      holds.mark(page);
      await expect(page.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await expect(page.locator("input").first().screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await expect(page.pdf()).rejects.toThrow(STRICT_REFUSAL);
      // Another page of the same origin is still held.
      await page.goto(`${web.url}/elsewhere`);
      await expect(page.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await page.goto(`${web.other}/elsewhere`);
      expect((await page.screenshot()).length).toBeGreaterThan(0);
      expect((await page.pdf()).length).toBeGreaterThan(0);
      // Released for good: back on the first origin it takes shots again.
      await page.goto(`${web.url}/elsewhere`);
      expect((await page.screenshot()).length).toBeGreaterThan(0);
    });
  },
);

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const USERNAME = "alice.capture@example.com";
const VAULT_PASSWORD = "Capture-Pa55-8812";

describe.skipIf(reason !== undefined)(
  reason ? `browser_take_screenshot covers fields (skipped: ${reason})` : "browser_take_screenshot covers fields",
  () => {
    let sb: Sandbox;
    const running: StdioClientTransport[] = [];
    beforeEach(() => {
      sb = sandbox();
      fakeSecretStore(sb);
    });
    afterEach(async () => {
      for (const t of running.splice(0)) await t.close().catch(() => {});
      await stopSandboxProcesses(sb.home);
      sb.cleanup();
    });

    async function start(id: string, args: string[] = [], env: Record<string, string> = {}): Promise<Client> {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "--identity", id, "--headless", ...args],
        env: { ...(sb.env as Record<string, string>), ...env },
        cwd: sb.home,
        stderr: "pipe",
      });
      running.push(transport);
      const client = new Client({ name: "capture-mask", version: "0.0.0" });
      await client.connect(transport);
      return client;
    }
    type Content = { type: string; text?: string; data?: string };
    const shot = async (client: Client) => {
      const res = await client.callTool({ name: "browser_take_screenshot", arguments: {} });
      const content = (res.content ?? []) as Content[];
      const text = content.map((c) => c.text ?? "").join("\n");
      const image = content.find((c) => c.type === "image" && c.data);
      return {
        error: Boolean(res.isError),
        text,
        png: image ? PNG.sync.read(Buffer.from(image.data!, "base64")) : undefined,
      };
    };
    const clean = (text: string) => {
      const leaks = [USERNAME, VAULT_PASSWORD, PASSWORD, CODE].filter((v) => text.includes(v));
      expect(leaks.length, "a secret in a tool result").toBe(0);
    };

    it("covers the fields a person typed into, says so, and leaves the decoy", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("cap", sb.env);
      const client = await start("cap");
      await client.callTool({ name: "browser_navigate", arguments: { url: `${web.url}/typed` } });
      const got = await shot(client);
      expect(got.error, got.text).toBe(false);
      clean(got.text);
      expect(got.text).toMatch(
        /The image covers 2 fields that hold a password or a one-time code, so their values do not show\./,
      );
      expect(got.png).toBeDefined();
      const png = got.png!;
      // Where each field is, in CSS pixels, and the shot's scale against them.
      const rects = await client.callTool({
        name: "browser_evaluate",
        arguments: {
          function: `() => ({ w: innerWidth, boxes: ["user", "pw", "code", "decoy"].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }) })`,
        },
      });
      const raw = ((rects.content ?? []) as Content[]).map((c) => c.text ?? "").join("\n");
      const body = /### Result\n([\s\S]*?)(?:\n###|$)/.exec(raw)?.[1];
      expect(body, raw.slice(0, 300)).toBeDefined();
      const { w, boxes } = JSON.parse(body!) as {
        w: number;
        boxes: { x: number; y: number; width: number; height: number }[];
      };
      const scale = png.width / w;
      const scaled = (b: (typeof boxes)[number]) => ({
        x: b.x * scale,
        y: b.y * scale,
        width: b.width * scale,
        height: b.height * scale,
      });
      expect(coveredIn(png, scaled(boxes[1]!))).toBe(true); // password
      expect(coveredIn(png, scaled(boxes[2]!))).toBe(true); // one-time code
      expect(coveredIn(png, scaled(boxes[3]!))).toBe(false); // decoy
      expect(coveredIn(png, scaled(boxes[0]!))).toBe(false); // empty username
    });

    it("strict: refuses a screenshot after browser_login filled the tab, until it shows another site", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("strict", sb.env);
      await vaultAdd(
        "strict",
        "local",
        { urls: [`${web.url}/login`], username: USERNAME, password: VAULT_PASSWORD },
        { env: sb.env },
      );
      vaultSetSubmit("strict", "confirm", { env: sb.env });
      const client = await start("strict", ["--strict-captures", "on"]);
      await client.callTool({ name: "browser_navigate", arguments: { url: `${web.url}/login` } });
      const before = await shot(client);
      expect(before.error, before.text).toBe(false);
      const login = await client.callTool({ name: "browser_login", arguments: { site: "local" } });
      expect(login.isError, JSON.stringify(login.content).slice(0, 300)).toBeFalsy();
      const refused = await shot(client);
      expect(refused.error).toBe(true);
      expect(refused.png).toBeUndefined();
      expect(refused.text).toContain(STRICT_REFUSAL);
      clean(refused.text);
      await client.callTool({ name: "browser_navigate", arguments: { url: `${web.other}/elsewhere` } });
      const after = await shot(client);
      expect(after.error, after.text).toBe(false);
      expect(after.png).toBeDefined();
    });

    it("off: browser_login's tab takes a screenshot with both fields covered", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("loose", sb.env);
      await vaultAdd(
        "loose",
        "local",
        { urls: [`${web.url}/login`], username: USERNAME, password: VAULT_PASSWORD },
        { env: sb.env },
      );
      vaultSetSubmit("loose", "confirm", { env: sb.env });
      const client = await start("loose");
      await client.callTool({ name: "browser_navigate", arguments: { url: `${web.url}/login` } });
      await client.callTool({ name: "browser_login", arguments: { site: "local" } });
      const got = await shot(client);
      expect(got.error, got.text).toBe(false);
      clean(got.text);
      expect(got.text).toMatch(
        /The image covers 2 fields that hold a password or a value turno hides from results, so their values do not show\./,
      );
    });
  },
);

// The cover's color is the one the checks above look for.
it("covers with #2b2b2b", () => {
  expect(COVER_COLOR).toBe("#2b2b2b");
});
