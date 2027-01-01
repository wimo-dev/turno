import { readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type Browser, type ElementHandle, type Locator, type Page, chromium } from "patchright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  COVER_COLOR,
  COVER_OFF_LINE,
  CaptureHolds,
  KEPT_REFUSAL,
  type KeptField,
  STRICT_REFUSAL,
  captureCoverSetting,
  captureRefusal,
  capturesPlainly,
  cardDigits,
  cardIn,
  coverCaptures,
  coveredLine,
  painted,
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
type Pixels = { width: number; height: number; data: Buffer | Uint8Array };
const require_ = createRequire(import.meta.url);
const { PNG } = require_("patchright-core/lib/utilsBundle") as {
  PNG: { sync: { read(b: Buffer): Pixels; write(p: Pixels): Buffer } };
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

const rgb = (png: Pixels, x: number, y: number) => {
  const i = (Math.round(y) * png.width + Math.round(x)) * 4;
  return [png.data[i]!, png.data[i + 1]!, png.data[i + 2]!];
};
const COVER = [0x2b, 0x2b, 0x2b];
/** Whether the 9 points of a 3x3 grid inside `box` all have the cover's color. */
const coveredIn = (png: Pixels, box: { x: number; y: number; width: number; height: number }, slack = 2) =>
  [0.2, 0.5, 0.8].every((fx) =>
    [0.25, 0.5, 0.75].every((fy) => {
      const c = rgb(png, box.x + box.width * fx, box.y + box.height * fy);
      return c.every((v, i) => Math.abs(v - COVER[i]!) <= slack);
    }),
  );
/** Whether the four corners of `box`, 1 pixel in, have the cover's color. */
const cornersIn = (png: Pixels, box: { x: number; y: number; width: number; height: number }) =>
  [
    [box.x + 1, box.y + 1],
    [box.x + box.width - 2, box.y + 1],
    [box.x + 1, box.y + box.height - 2],
    [box.x + box.width - 2, box.y + box.height - 2],
  ].every(([x, y]) => rgb(png, x!, y!).every((v, i) => Math.abs(v - COVER[i]!) <= 2));

/** Where `/closed` draws its username, password and one-time code fields, in CSS pixels. */
const CLOSED_X = 10;
const CLOSED_Y = [10, 60, 110] as const;
const CLOSED_W = 300;
const CLOSED_H = 30;
/** How many pixels 3 px inside `box` have the cover's color, of how many. */
const paintedIn = (png: Pixels, box: { x: number; y: number; width: number; height: number }) => {
  let hit = 0;
  let all = 0;
  for (let y = box.y + 3; y < box.y + box.height - 3; y++)
    for (let x = box.x + 3; x < box.x + box.width - 3; x++) {
      all++;
      if (rgb(png, x, y).every((v, i) => Math.abs(v - COVER[i]!) <= 2)) hit++;
    }
  return { hit, all };
};

/** A page server on 127.0.0.1; `localhost` on the same port is another origin. */
async function site(): Promise<{ url: string; other: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url?.startsWith("/login"))
      res.end(`<title>Sign in</title><form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username" style="width:300px;height:30px"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password" style="width:300px;height:30px"></label>
        <button>Sign in</button></form>`);
    else if (req.url?.startsWith("/closed"))
      res.end(`<title>Sign in</title><style>body { margin: 0; background: #fff }</style><div id="host"></div><script>
        const root = document.getElementById("host").attachShadow({ mode: "closed" });
        root.innerHTML = '<style>input { position: absolute; left: ${CLOSED_X}px; width: ${CLOSED_W}px; height: ${CLOSED_H}px; margin: 0; padding: 0 4px; box-sizing: border-box; border: 0; background: #fff; color: #000; font: 20px sans-serif }</style>'
          + '<form><input name="email" type="email" autocomplete="username" style="top: ${CLOSED_Y[0]}px">'
          + '<input name="password" type="password" autocomplete="current-password" style="top: ${CLOSED_Y[1]}px">'
          + '<input name="otp" autocomplete="one-time-code" inputmode="numeric" style="top: ${CLOSED_Y[2]}px">'
          + '<button style="position: absolute; left: 10px; top: 160px">Sign in</button></form>';
        root.querySelector("form").addEventListener("submit", (e) => e.preventDefault());
        // A sign-in that stays in the document: once the code is in, the form goes and a greeting shows.
        if (location.search === "?signed-in")
          root.querySelector("[name=otp]").addEventListener("input", (e) => {
            if (e.target.value.length === 6) setTimeout(() => { document.getElementById("host").remove(); document.body.insertAdjacentHTML("beforeend", "<p>Signed in</p>"); });
          });
        // A show-password toggle: the password input turns to text as it is filled.
        if (location.search === "?toggle")
          root.querySelector("[name=password]").addEventListener("input", (e) => { e.target.type = "text"; });</script>`);
    else if (req.url?.startsWith("/typed"))
      res.end(`<title>Typed</title>${FORM}<script>
        document.getElementById("pw").value = ${JSON.stringify(PASSWORD)};
        document.getElementById("code").value = ${JSON.stringify(CODE)};
        document.getElementById("decoy").value = ${JSON.stringify(DECOY)};</script>`);
    else if (req.url?.startsWith("/mid"))
      res.end(
        `<title>Mid</title><style>body{margin:0}</style><iframe src="/field?inner" style="display:block;width:280px;height:140px;border:0"></iframe>`,
      );
    else if (req.url?.startsWith("/reflect"))
      res.end(
        `<title>Reflect</title><style>body{margin:0}</style><input id="fpw" type="password" style="display:block;margin:10px;width:200px;height:30px;background:#fff;-webkit-box-reflect:below 10px">`,
      );
    else if (req.url?.startsWith("/field"))
      res.end(
        `<title>Field</title><style>body{margin:0}</style><input id="fpw" type="password" style="display:block;margin:10px;width:300px;height:30px;background:#fff">`,
      );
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
    let port2: Awaited<ReturnType<typeof site>>;
    const launch = () => chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
    beforeAll(async () => {
      home = sandbox();
      browser = await launch();
      web = await site();
      port2 = await site();
    });
    afterAll(async () => {
      await browser?.close();
      await web?.close();
      await port2?.close();
      home?.cleanup();
    });

    // Every page of `browser` shares this cover: it hides the synthetic vault username.
    const cover = { check: () => {}, hides: (v: string) => v === VAULT_USER };
    const page = async (scale?: number): Promise<Page> => {
      const context = await browser.newContext({
        viewport: { width: 600, height: 500 },
        ...(scale ? { deviceScaleFactor: scale } : {}),
      });
      const p = await context.newPage();
      onTestFinished(() => context.close());
      await p.goto(`${web.url}/blank`);
      coverCaptures(p, cover);
      return p;
    };
    const filled = async (scale?: number): Promise<Page> => {
      const p = await page(scale);
      await p.setContent(FORM);
      await p.fill("#user", VAULT_USER);
      await p.fill("#pw", PASSWORD);
      await p.fill("#code", CODE);
      await p.fill("#decoy", DECOY);
      await p.locator("#inner").fill(PASSWORD);
      return p;
    };
    const boxOf = async (p: Page, selector: string) => (await p.locator(selector).boundingBox())!;
    const scaled = (b: { x: number; y: number; width: number; height: number }, k: number) => ({
      x: b.x * k,
      y: b.y * k,
      width: b.width * k,
      height: b.height * k,
    });
    const inPage = (p: Page, fn: string) => p.evaluate(fn, undefined, { isolatedContext: false });

    it("covers the password, one-time code, vault and shadow root fields, and leaves the others", async () => {
      const p = await filled();
      const png = PNG.sync.read(await p.screenshot());
      for (const sel of ["#user", "#pw", "#code", "#inner"])
        expect(coveredIn(png, await boxOf(p, sel)), sel).toBe(true);
      expect(coveredIn(png, await boxOf(p, "#decoy"))).toBe(false);
      const kinds = takeCovered(p);
      expect([...(kinds ?? [])].sort()).toEqual(["hidden value", "one-time code", "password", "password"]);
      expect(takeCovered(p)).toBeUndefined();
      expect(coveredLine(kinds!)).toBe(
        "The image covers 4 fields that hold a password, a one-time code or a value turno hides from results, so their values do not show.",
      );
    });

    it("draws nothing in the page: its observer records nothing, and its styles change nothing", async () => {
      const p = await filled();
      await inPage(
        p,
        `(() => {
          const style = document.createElement("style");
          style.textContent = "x-pw-glass { opacity: 0 !important } * { outline: none }";
          document.head.append(style);
          window.seen = [];
          new MutationObserver((records) => { for (const r of records) window.seen.push(r.type + " " + r.target.nodeName); })
            .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        })()`,
      );
      const png = PNG.sync.read(await p.screenshot());
      const jpeg = await p.screenshot({ type: "jpeg", quality: 90 });
      await p.locator("#pw").screenshot();
      expect(await inPage(p, "window.seen")).toEqual([]);
      expect(coveredIn(png, await boxOf(p, "#pw"))).toBe(true);
      // A JPEG is painted too (its compression leaves the gray a few levels off).
      const { jpegjs } = require_("patchright-core/lib/utilsBundle") as {
        jpegjs: { decode(b: Buffer): Pixels };
      };
      expect(coveredIn(jpegjs.decode(jpeg), await boxOf(p, "#code"), 10)).toBe(true);
    });

    it("covers a button label the redactor hides and a card number by its digits, and no other number", async () => {
      const p = await page();
      await p.setContent(
        `<style>body{margin:0} input{display:block;margin:10px;width:300px;height:30px;background:#fff}</style>
        <input id="button" type="button" value="${VAULT_USER}">
        <input id="card" value="4111 1111 1111 1111">
        <input id="dashed" value="5500-0000-0000-0004">
        <input id="other" value="4111 1111 1111 1112">
        <input id="short" value="12345">
        <textarea id="area" style="display:block;margin:10px;width:300px;height:30px">${VAULT_USER}</textarea>`,
      );
      const png = PNG.sync.read(await p.screenshot());
      for (const sel of ["#button", "#card", "#dashed", "#area"])
        expect(coveredIn(png, await boxOf(p, sel)), sel).toBe(true);
      for (const sel of ["#other", "#short"]) expect(coveredIn(png, await boxOf(p, sel)), sel).toBe(false);
      expect([...(takeCovered(p) ?? [])].sort()).toEqual(["card", "card", "hidden value", "hidden value"]);
    });

    it("covers an element screenshot of a field, names only the fields in it, and covers a full-page shot", async () => {
      const p = await filled();
      const shot = PNG.sync.read(await p.locator("#pw").screenshot());
      expect(coveredIn(shot, { x: 0, y: 0, width: shot.width, height: shot.height })).toBe(true);
      expect(takeCovered(p)).toEqual(["password"]);
      const decoy = PNG.sync.read(await p.locator("#decoy").screenshot());
      expect(coveredIn(decoy, { x: 0, y: 0, width: decoy.width, height: decoy.height })).toBe(false);
      expect(takeCovered(p)).toBeUndefined();
      await p.evaluate(() => {
        document.body.style.height = "3000px";
        scrollTo(0, 40);
      });
      const path = join(home.home, "shots", "full.png");
      const full = PNG.sync.read(await p.screenshot({ fullPage: true, path }));
      const code = await boxOf(p, "#code");
      expect(coveredIn(full, { ...code, y: code.y + 40 })).toBe(true);
      // What is written is the painted image.
      expect(coveredIn(PNG.sync.read(readFileSync(path)), { ...code, y: code.y + 40 })).toBe(true);
    });

    it("covers at the device's scale", async () => {
      const p = await filled(2);
      const png = PNG.sync.read(await p.screenshot());
      expect(png.width).toBe(1200);
      expect(coveredIn(png, scaled(await boxOf(p, "#pw"), 2))).toBe(true);
      expect(coveredIn(png, scaled(await boxOf(p, "#decoy"), 2))).toBe(false);
      const css = PNG.sync.read(await p.screenshot({ scale: "css" }));
      expect(coveredIn(css, await boxOf(p, "#code"))).toBe(true);
    });

    it("covers fields in same-origin and cross-origin frames, and says when there is nothing to cover", async () => {
      const p = await page();
      await p.setContent(
        `<style>body{margin:0} iframe{display:block;width:400px;height:150px;border:3px solid #000;padding:5px}</style>
        <iframe id="same" src="${web.url}/field"></iframe><iframe id="cross" src="${web.other}/field"></iframe>`,
      );
      await p.waitForLoadState("load");
      const [same, cross] = [p.frame({ url: `${web.url}/field` })!, p.frame({ url: `${web.other}/field` })!];
      expect(await capturesPlainly(p)).toBe(true);
      await p.screenshot();
      expect(takeCovered(p)).toBeUndefined();
      await same.fill("#fpw", PASSWORD);
      await cross.fill("#fpw", CODE);
      expect(await capturesPlainly(p)).toBe(false);
      const png = PNG.sync.read(await p.screenshot());
      // Placed past each frame's border and padding (3 + 5 pixels), up to the corners.
      const box = async (f: typeof same) => {
        const local = (await f.evaluate(() => {
          const r = document.getElementById("fpw")!.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }))!;
        const el = (await (await f.frameElement()).boundingBox())!;
        return { ...local, x: el.x + 8 + local.x, y: el.y + 8 + local.y };
      };
      for (const f of [same, cross]) {
        expect(coveredIn(png, await box(f))).toBe(true);
        expect(cornersIn(png, await box(f))).toBe(true);
      }
      expect(takeCovered(p)).toEqual(["password", "password"]);
    });

    it("covers the whole of a frame that does not answer in time", async () => {
      const p = await page();
      await p.setContent(
        `<style>body{margin:0}</style><input id="decoy" style="display:block;width:300px;height:30px;background:#fff" value="${DECOY}">
        <iframe id="busy" style="display:block;width:400px;height:150px;border:0" src="${web.other}/field"></iframe>`,
      );
      await p.waitForLoadState("load");
      const busy = p.frame({ url: `${web.other}/field` })!;
      await busy.fill("#fpw", CODE);
      // Busy for 4 s from 100 ms on: past the 2 s the read waits for.
      await busy.evaluate(() => {
        setTimeout(() => {
          const end = Date.now() + 4_000;
          while (Date.now() < end) {}
        }, 100);
      });
      await new Promise((r) => setTimeout(r, 300));
      const png = PNG.sync.read(await p.screenshot());
      const frame = (await p.locator("#busy").boundingBox())!;
      expect(coveredIn(png, frame)).toBe(true);
      expect(coveredIn(png, await boxOf(p, "#decoy"))).toBe(false);
      expect(takeCovered(p)).toEqual(["frame"]);
      expect(coveredLine(["frame"])).toBe(
        "The image covers a frame whole: turno could not read the fields in it within 2 s.",
      );
    });

    it("covers a frame whole in a page that scales, rotates or skews a frame, and says so", async () => {
      for (const origin of [web.url, web.other]) {
        const p = await page();
        await p.setContent(
          `<style>body{margin:0} iframe{display:block;width:300px;height:150px;border:0;transform-origin:0 0}</style>
          <iframe id="tall" style="transform:scaleY(2)" src="${origin}/field?tall"></iframe>
          <iframe id="moved" style="transform:translate(20px, 30px)" src="${origin}/field?moved"></iframe>`,
        );
        await p.waitForLoadState("load");
        const tall = p.frame({ url: `${origin}/field?tall` })!;
        await tall.fill("#fpw", CODE);
        const png = PNG.sync.read(await p.screenshot());
        const frame = await boxOf(p, "#tall");
        expect(frame.height, origin).toBeGreaterThan(290);
        expect(coveredIn(png, frame), origin).toBe(true);
        expect(cornersIn(png, frame), origin).toBe(true);
        expect(takeCovered(p), origin).toEqual(["frame-transformed"]);
        expect(coveredLine(["frame-transformed"])).toBe(
          "The image covers a frame whole: the page rotates, scales or skews a frame, so turno cannot place the fields in it.",
        );
      }
      // A frame moved by a translation alone has its fields placed.
      const p = await page();
      await p.setContent(
        `<style>body{margin:0} iframe{display:block;width:300px;height:150px;border:0}</style>
        <iframe id="moved" style="transform:translate(20px, 30px)" src="${web.other}/field?moved"></iframe>`,
      );
      await p.waitForLoadState("load");
      const moved = p.frame({ url: `${web.other}/field?moved` })!;
      await moved.fill("#fpw", PASSWORD);
      const png = PNG.sync.read(await p.screenshot());
      const el = (await (await moved.frameElement()).boundingBox())!;
      const local = await moved.evaluate(() => {
        const r = document.getElementById("fpw")!.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      // The part of the field the 300 pixel wide frame shows.
      const field = { ...local, x: el.x + local.x, y: el.y + local.y, width: Math.min(local.width, 300 - local.x) };
      expect(cornersIn(png, field)).toBe(true);
      expect(coveredIn(png, { x: el.x + 10, y: el.y + 60, width: 200, height: 40 })).toBe(false);
      expect(takeCovered(p)).toEqual(["password"]);
    });

    it("covers the frame a page transforms whole when a frame inside it has something to cover", async () => {
      for (const origin of [web.url, web.other]) {
        const p = await page();
        await p.setContent(
          `<style>body{margin:0}</style><iframe id="tall" src="${origin}/mid" style="display:block;width:300px;height:150px;border:0;transform-origin:0 0;transform:scaleY(2)"></iframe>`,
        );
        await p.waitForLoadState("load");
        const inner = p.frame({ url: `${origin}/field?inner` })!;
        await inner.waitForSelector("#fpw");
        await inner.fill("#fpw", CODE);
        const png = PNG.sync.read(await p.screenshot());
        const frame = await boxOf(p, "#tall");
        expect(frame.height, origin).toBeGreaterThan(290);
        expect(coveredIn(png, frame), origin).toBe(true);
        expect(cornersIn(png, frame), origin).toBe(true);
        expect(takeCovered(p), origin).toEqual(["frame-transformed"]);
      }
    });

    it("covers the whole area when a field to cover is drawn with an effect it cannot place", async () => {
      const p = await page();
      await p.setContent(
        `<style>body{margin:0} input{display:block;margin:10px;width:200px;height:30px;background:#fff}</style>
        <input id="plain" value="${DECOY}" style="filter:blur(1px)">
        <input id="code" autocomplete="one-time-code" value="${CODE}" style="-webkit-box-reflect:below 10px">`,
      );
      const png = PNG.sync.read(await p.screenshot());
      expect(cornersIn(png, { x: 0, y: 0, width: png.width, height: png.height })).toBe(true);
      expect(coveredIn(png, { x: 0, y: 0, width: png.width, height: png.height })).toBe(true);
      expect(takeCovered(p)).toEqual(["page-effect"]);
      expect(coveredLine(["page-effect"])).toBe(
        "The image is covered whole: the page draws a field to cover with an effect turno cannot place (a reflection, a filter, a mask, a shadow or a transform).",
      );
      // In a child frame, that frame alone; a field with nothing to cover may carry an effect.
      const q = await page();
      await q.setContent(
        `<style>body{margin:0}</style><input id="plain" value="${DECOY}" style="display:block;width:200px;height:30px;background:#fff;filter:blur(1px)">
        <iframe id="shiny" src="${web.other}/reflect" style="display:block;width:300px;height:150px;border:0"></iframe>`,
      );
      await q.waitForLoadState("load");
      await q.frame({ url: `${web.other}/reflect` })!.fill("#fpw", PASSWORD);
      const shot = PNG.sync.read(await q.screenshot());
      const frame = await boxOf(q, "#shiny");
      expect(cornersIn(shot, frame)).toBe(true);
      expect(coveredIn(shot, frame)).toBe(true);
      expect(coveredIn(shot, await boxOf(q, "#plain"))).toBe(false);
      expect(takeCovered(q)).toEqual(["frame-effect"]);
    });

    it("covers the whole image of a page zoomed in when it has something to cover, at 110% and 150%", async () => {
      for (const zoom of [1.1, 1.5]) {
        // A field in the main frame, and one in a frame of another process with a border and padding.
        for (const inFrame of [false, true]) {
          const p = await page();
          await p.setContent(
            inFrame
              ? `<style>body{margin:0}</style><iframe src="${web.other}/field?zoom" style="display:block;width:330px;height:150px;border:12px solid #00f;padding:17px"></iframe>`
              : `<style>body{margin:0}</style><input id="code" autocomplete="one-time-code" value="${CODE}" style="display:block;margin:100px 10px;width:200px;height:30px;background:#fff">`,
          );
          await p.waitForLoadState("load");
          if (inFrame) await p.frame({ url: `${web.other}/field?zoom` })!.fill("#fpw", CODE);
          const cdp = await p.context().newCDPSession(p);
          await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: zoom });
          const png = PNG.sync.read(await p.screenshot());
          const all = { x: 0, y: 0, width: png.width, height: png.height };
          expect(cornersIn(png, all), `${zoom} ${inFrame}`).toBe(true);
          expect(coveredIn(png, all), `${zoom} ${inFrame}`).toBe(true);
          expect(takeCovered(p), `${zoom} ${inFrame}`).toEqual(["page-zoomed"]);
        }
      }
      expect(coveredLine(["page-zoomed"])).toBe(
        "The image is covered whole: the page is zoomed in, so turno cannot place the fields to cover.",
      );
      // Zoomed in with nothing to cover: the image is left as it is.
      const q = await page();
      await q.setContent(`<p>Nothing filled</p>`);
      await (await q.context().newCDPSession(q)).send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.5 });
      await q.screenshot();
      expect(takeCovered(q)).toBeUndefined();
    });

    it("covers the whole image when an element around a slotted field reflects it", async () => {
      const p = await page();
      await p.setContent(
        `<style>body{margin:0}</style><div id="host"><input id="code" autocomplete="one-time-code" value="${CODE}" style="display:block;margin:10px;width:200px;height:30px;background:#fff"></div>
        <script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<div style="height:140px;-webkit-box-reflect:below 10px"><slot></slot></div>';</script>`,
      );
      const png = PNG.sync.read(await p.screenshot());
      expect(cornersIn(png, { x: 0, y: 0, width: png.width, height: png.height })).toBe(true);
      expect(takeCovered(p)).toEqual(["page-effect"]);
    });

    it("reads an option by its label, in a list and as a drop-down's choice", async () => {
      const p = await page();
      await p.setContent(
        `<style>body{margin:0} select{display:block;margin:10px;width:300px;height:30px;background:#fff}</style>
        <select id="multi" multiple style="height:60px"><option selected>Plain</option><option label="4111 1111 1111 1111">other</option></select>
        <select id="drop"><option selected label="${VAULT_USER}">plain</option></select>
        <select id="calm"><option selected label="Calm">plain</option><option label="4111 1111 1111 1111">x</option></select>`,
      );
      const png = PNG.sync.read(await p.screenshot());
      for (const sel of ["#multi", "#drop"]) expect(coveredIn(png, await boxOf(p, sel)), sel).toBe(true);
      expect(coveredIn(png, await boxOf(p, "#calm"))).toBe(false);
      expect([...(takeCovered(p) ?? [])].sort()).toEqual(["card", "hidden value"]);
    });

    it("covers a card number inside other text, and the options a list shows", async () => {
      const p = await page();
      await p.setContent(
        `<style>body{margin:0} input,textarea,select{display:block;margin:10px;width:300px;height:30px;background:#fff}</style>
        <input id="text" value="Card 4111 1111 1111 1111">
        <textarea id="note">Pay with 5500-0000-0000-0004 today</textarea>
        <select id="multi" multiple style="height:60px"><option selected>Plain</option><option>4111 1111 1111 1111</option></select>
        <select id="list" size="3" style="height:60px"><option>One</option><option>${VAULT_USER}</option><option>Three</option></select>
        <select id="drop"><option selected>Plain</option><option>4111 1111 1111 1111</option></select>
        <input id="dates" value="Order 12345 on 2026-12-28">`,
      );
      const png = PNG.sync.read(await p.screenshot());
      for (const sel of ["#text", "#note", "#multi", "#list"])
        expect(coveredIn(png, await boxOf(p, sel)), sel).toBe(true);
      for (const sel of ["#drop", "#dates"]) expect(coveredIn(png, await boxOf(p, sel)), sel).toBe(false);
      expect([...(takeCovered(p) ?? [])].sort()).toEqual(["card", "card", "card", "hidden value"]);
    });

    it("covers the whole image when the page has more filled fields than it reads, and says why", async () => {
      const p = await page();
      await p.setContent(
        `<style>body{margin:0} .n{position:absolute;top:0;left:0;width:1px;height:1px;border:0;padding:0}</style>
        ${'<input class="n" value="x">'.repeat(20_001)}
        <input id="code" autocomplete="one-time-code" value="${CODE}" style="position:absolute;top:200px;left:10px;width:300px;height:30px">`,
      );
      const png = PNG.sync.read(await p.screenshot());
      expect(coveredIn(png, { x: 0, y: 0, width: png.width, height: png.height })).toBe(true);
      expect(cornersIn(png, { x: 0, y: 0, width: png.width, height: png.height })).toBe(true);
      expect(takeCovered(p)).toEqual(["page-overflow"]);
      expect(coveredLine(["page-overflow"])).toBe(
        "The image is covered whole: the page holds over 20000 filled fields, more than turno reads before a screenshot.",
      );
    });

    it("covers every filled field of a frame with more than it checks", async () => {
      const p = await page();
      await p.setContent(
        `<style>body{margin:0} .n{width:12px;height:12px;margin:0;padding:0;border:0}</style>
        <input id="first" class="n" value="x"> ${'<input class="n" value="x">'.repeat(1000)}
        <input id="code" autocomplete="one-time-code" value="${CODE}" style="position:absolute;top:200px;left:10px;width:300px;height:30px">`,
      );
      const png = PNG.sync.read(await p.screenshot());
      expect(coveredIn(png, await boxOf(p, "#code"))).toBe(true);
      expect(coveredIn(png, await boxOf(p, "#first"))).toBe(true);
      // Every filled field of the frame, the one-time code past the 1,000 checked among them.
      const kinds = takeCovered(p) ?? [];
      expect(kinds).toHaveLength(1002);
      expect(new Set(kinds)).toEqual(new Set(["unchecked"]));
    });

    it("strict: refuses screenshots and PDFs of a held tab until it shows another origin", async () => {
      const p = await page();
      await p.goto(`${web.url}/login`);
      const holds = new CaptureHolds();
      const strict = { check: (x: Page) => (holds.holds(x) ? raise() : undefined), hides: () => false };
      coverCaptures(p, strict);
      expect((await p.screenshot()).length).toBeGreaterThan(0);
      holds.mark(p);
      await expect(p.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await expect(p.locator("input").first().screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await expect(p.pdf()).rejects.toThrow(STRICT_REFUSAL);
      expect(captureRefusal(p)).toBe(STRICT_REFUSAL);
      // Another page of the same origin is still held.
      await p.goto(`${web.url}/elsewhere`);
      await expect(p.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      // Another origin releases it, without a capture there; back on the first, it takes shots.
      await p.goto(`${web.other}/elsewhere`);
      await p.goto(`${web.url}/elsewhere`);
      expect((await p.screenshot()).length).toBeGreaterThan(0);
      expect((await p.pdf()).length).toBeGreaterThan(0);
      expect(captureRefusal(p)).toBeUndefined();
      // Another port is another origin.
      holds.mark(p);
      await expect(p.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await p.goto(`${port2.url}/elsewhere`);
      expect((await p.screenshot()).length).toBeGreaterThan(0);
    });

    it("strict: a blank page holds its opener's origin, through a fragment change", async () => {
      const p = await page();
      await p.goto(`${web.url}/elsewhere`);
      const holds = new CaptureHolds();
      const [popup] = await Promise.all([p.waitForEvent("popup"), inPage(p, `void window.open("about:blank")`)]);
      expect(popup.url()).toBe("about:blank");
      // Its own cover: the context's is the shared one above, which never refuses.
      coverCaptures(popup, { check: (x: Page) => (holds.holds(x) ? raise() : undefined), hides: () => false });
      holds.mark(popup);
      await expect(popup.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await popup.evaluate(() => {
        location.hash = "part";
      });
      await expect.poll(() => popup.url()).toBe("about:blank#part");
      await expect(popup.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      // The same origin as its opener's keeps it; another releases it.
      await popup.goto(`${web.url}/elsewhere`);
      await expect(popup.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await popup.goto(`${web.other}/elsewhere`);
      expect((await popup.screenshot()).length).toBeGreaterThan(0);
    });

    it("covers and holds the pages of another context of the browser and their popups, strict on and off", async () => {
      const own = await launch();
      onTestFinished(() => own.close());
      let strict = true;
      const holds = new CaptureHolds();
      const first = await own.newPage({ viewport: { width: 600, height: 500 } });
      coverCaptures(first, {
        check: (x: Page) => (strict && holds.holds(x) ? raise() : undefined),
        hides: () => false,
      });
      // A context opened later, as `browser_tabs new` with an isolated context does, never registered.
      const isolated = await own.newContext({ viewport: { width: 600, height: 500 } });
      const other = await isolated.newPage();
      await other.goto(`${web.url}/typed`);
      const png = PNG.sync.read(await other.screenshot());
      expect(coveredIn(png, await boxOf(other, "#pw"))).toBe(true);
      expect(coveredIn(png, await boxOf(other, "#decoy"))).toBe(false);
      const [popup] = await Promise.all([
        other.waitForEvent("popup"),
        other.evaluate((u) => void window.open(u), `${web.url}/typed`, { isolatedContext: false }),
      ]);
      await popup.waitForLoadState("load");
      await popup.setViewportSize({ width: 600, height: 500 });
      const popped = PNG.sync.read(await popup.screenshot());
      expect(coveredIn(popped, await boxOf(popup, "#code"))).toBe(true);
      holds.mark(other);
      await expect(other.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await expect(other.pdf()).rejects.toThrow(STRICT_REFUSAL);
      expect((await first.screenshot()).length).toBeGreaterThan(0);
      strict = false;
      const loose = PNG.sync.read(await other.screenshot());
      expect(coveredIn(loose, await boxOf(other, "#pw"))).toBe(true);
    });

    it("off: the bytes of a capture without covering, no read of the page, and strict still refuses", async () => {
      const own = await launch();
      onTestFinished(() => own.close());
      const p = await own.newPage({ viewport: { width: 600, height: 500 } });
      await p.setContent(FORM);
      await p.fill("#pw", PASSWORD);
      await p.fill("#code", CODE);
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      // The same page and options, before any cover is registered for this browser.
      const before = {
        png: await p.screenshot(),
        jpeg: await p.screenshot({ type: "jpeg", quality: 80 }),
        full: await p.screenshot({ fullPage: true }),
        element: await p.locator("#pw").screenshot(),
      };
      let strict = false;
      const holds = new CaptureHolds();
      coverCaptures(p, {
        check: (x: Page) => (strict && holds.holds(x) ? raise() : undefined),
        hides: () => true,
        paints: false,
      });
      const frame = p.mainFrame() as unknown as { evaluate: (...a: unknown[]) => Promise<unknown> };
      const evaluate = frame.evaluate.bind(frame);
      let reads = 0;
      frame.evaluate = (...a: unknown[]) => {
        reads++;
        return evaluate(...a);
      };
      expect((await p.screenshot()).equals(before.png)).toBe(true);
      expect((await p.screenshot({ type: "jpeg", quality: 80 })).equals(before.jpeg)).toBe(true);
      expect((await p.screenshot({ fullPage: true })).equals(before.full)).toBe(true);
      expect((await p.locator("#pw").screenshot()).equals(before.element)).toBe(true);
      expect(await capturesPlainly(p)).toBe(true);
      expect(takeCovered(p)).toBeUndefined();
      expect(reads).toBe(0);
      holds.mark(p);
      strict = true;
      await expect(p.screenshot()).rejects.toThrow(STRICT_REFUSAL);
      await expect(p.pdf()).rejects.toThrow(STRICT_REFUSAL);
    });

    it("leaves a browser that was never registered as it is", async () => {
      const own = await launch();
      onTestFinished(() => own.close());
      const p = await own.newPage({ viewport: { width: 600, height: 500 } });
      await p.setContent(FORM);
      await p.fill("#pw", PASSWORD);
      const png = PNG.sync.read(await p.screenshot());
      expect(coveredIn(png, await boxOf(p, "#pw"))).toBe(false);
      expect(await capturesPlainly(p)).toBe(true);
    });
  },
);

const raise = (): never => {
  throw new Error(STRICT_REFUSAL);
};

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

    let stderr = "";
    async function start(id: string, args: string[] = [], env: Record<string, string> = {}): Promise<Client> {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "--identity", id, "--headless", ...args],
        env: { ...(sb.env as Record<string, string>), ...env },
        cwd: sb.home,
        stderr: "pipe",
      });
      running.push(transport);
      stderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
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

    it("--capture-cover off says so once as it starts, and the screenshot shows the fields as the page does", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("bare", sb.env);
      const client = await start("bare", [], { TURNO_BROWSER_CAPTURE_COVER: "off" });
      await client.callTool({ name: "browser_navigate", arguments: { url: `${web.url}/typed` } });
      const got = await shot(client);
      expect(got.error, got.text).toBe(false);
      expect(got.text).not.toMatch(/The image covers/);
      expect(stderr.split("\n").filter((l) => l === COVER_OFF_LINE)).toHaveLength(1);
      const rects = await client.callTool({
        name: "browser_evaluate",
        arguments: {
          function: `() => ({ w: innerWidth, box: (() => { const r = document.getElementById("pw").getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })() })`,
        },
      });
      const raw = ((rects.content ?? []) as Content[]).map((c) => c.text ?? "").join("\n");
      const { w, box } = JSON.parse(/### Result\n([\s\S]*?)(?:\n###|$)/.exec(raw)![1]!) as {
        w: number;
        box: { x: number; y: number; width: number; height: number };
      };
      const k = got.png!.width / w;
      expect(coveredIn(got.png!, { x: box.x * k, y: box.y * k, width: box.width * k, height: box.height * k })).toBe(
        false,
      );
    });

    it("strict: refuses a screenshot after browser_login filled the tab, until it shows another origin", async () => {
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

    it("strict off: browser_login's tab takes a screenshot with both fields covered", async () => {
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

    const closedCase = async (query: string, removed = false) => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("closed", sb.env);
      await vaultAdd(
        "closed",
        "local",
        { urls: [`${web.url}/closed${query}`], username: USERNAME, password: VAULT_PASSWORD, totp: "JBSWY3DPEHPK3PXP" },
        { env: sb.env },
      );
      vaultSetSubmit("closed", "confirm", { env: sb.env });
      const client = await start("closed");
      await client.callTool({ name: "browser_navigate", arguments: { url: `${web.url}/closed${query}` } });
      // The page's own fields, read from the PNG at the places the page draws them (no script
      // runs before browser_login, which would refuse to fill).
      const boxes = CLOSED_Y.map((y) => ({ x: CLOSED_X, y, width: CLOSED_W, height: CLOSED_H }));
      const before = await shot(client);
      expect(before.error, before.text).toBe(false);
      for (const box of boxes) expect(paintedIn(before.png!, box).hit).toBe(0);
      const login = await client.callTool({ name: "browser_login", arguments: { site: "local" } });
      const said = ((login.content ?? []) as Content[]).map((c) => c.text ?? "").join("\n");
      expect(login.isError, said.slice(0, 300)).toBeFalsy();
      expect(said).toMatch(/Filled the username, password and one-time code/);
      if (removed) {
        await client.callTool({ name: "browser_wait_for", arguments: { text: "Signed in" } });
        const signedIn = await shot(client);
        expect(signedIn.error, signedIn.text).toBe(false);
        clean(signedIn.text);
        expect(signedIn.text).not.toMatch(/The image covers/);
        for (const box of boxes) expect(paintedIn(signedIn.png!, box).hit).toBe(0);
        return;
      }
      const got = await shot(client);
      expect(got.error, got.text).toBe(false);
      clean(got.text);
      expect(got.text).toMatch(
        /The image covers 3 fields that hold a value turno hides from results, so their values do not show\./,
      );
      for (const [i, box] of boxes.entries()) {
        const { hit, all } = paintedIn(got.png!, box);
        expect(hit, ["username", "password", "one-time code"][i]).toBe(all);
      }
    };

    it("strict off: browser_login's fields in a closed shadow root are covered in its tab's screenshot", async () => {
      await closedCase("");
    });

    it("strict off: a password field in a closed shadow root that turns to text as it is filled stays covered", async () => {
      await closedCase("?toggle");
    });

    it("strict off: the screenshot after a sign-in that removed its closed shadow root form in the same document covers nothing", async () => {
      await closedCase("?signed-in", true);
    });
  },
);

// The cover's color is the one the checks above look for.
it("covers with #2b2b2b", () => {
  expect(COVER_COLOR).toBe("#2b2b2b");
});

it("covers unless --capture-cover off, the flag before TURNO_BROWSER_CAPTURE_COVER", () => {
  expect(captureCoverSetting(undefined, {})).toBe(true);
  expect(captureCoverSetting("off", {})).toBe(false);
  expect(captureCoverSetting(undefined, { TURNO_BROWSER_CAPTURE_COVER: "off" })).toBe(false);
  expect(captureCoverSetting("on", { TURNO_BROWSER_CAPTURE_COVER: "off" })).toBe(true);
  expect(captureCoverSetting(undefined, { TURNO_BROWSER_CAPTURE_COVER: "on" })).toBe(true);
});

it("finds a card number inside other text, by its digit groups", () => {
  for (const v of ["Card 4111 1111 1111 1111", "pay 5500-0000-0000-0004.", "4111111111111111", "a\n378282246310005\nb"])
    expect(cardIn(v), v).toBe(true);
  for (const v of [
    "Card 4111 1111 1111 1112",
    "Order 12345 on 2026-12-28",
    "41111111111111111111111",
    "phone 555 0100",
    "",
  ])
    expect(cardIn(v), v).toBe(false);
});

it("works out a chain of frames that cannot be read in time linear in their number", async () => {
  const read = {
    fields: [],
    frames: [],
    unchecked: false,
    overflow: false,
    bent: false,
    zoom: 1,
    root: [0, 0, 600, 500],
    view: [600, 500],
    scroll: [0, 0],
    doc: [600, 500],
    dpr: 1,
  };
  const calls = async (n: number) => {
    let count = 0;
    class StandInFrame {
      constructor(readonly parent?: StandInFrame) {}
      parentFrame() {
        count++;
        return this.parent ?? null;
      }
      isDetached() {
        return false;
      }
      evaluate() {
        return this.parent ? Promise.reject(new Error("not answering")) : Promise.resolve(read);
      }
      locator() {
        return { boundingBox: async () => null };
      }
      async frameElement() {
        return { boundingBox: async () => null, dispose: async () => {} };
      }
    }
    const main = new StandInFrame();
    const frames = [main];
    for (let i = 0; i < n; i++) frames.push(new StandInFrame(frames.at(-1)));
    class StandInPage {
      mainFrame() {
        return main;
      }
      frames() {
        return frames;
      }
      async screenshot() {
        return Buffer.alloc(0);
      }
      async pdf() {
        return Buffer.alloc(0);
      }
    }
    const page = new StandInPage() as unknown as Page;
    coverCaptures(page, { check: () => {}, hides: () => false });
    await capturesPlainly(page);
    return count;
  };
  const counts = [await calls(100), await calls(200), await calls(400)];
  expect(counts[2]!).toBeLessThan(8 * 400);
  expect(counts[2]! / counts[0]!).toBeLessThan(6);
});

it("places sibling frames in time linear in their number", async () => {
  const view = { root: [0, 0, 300, 150], view: [300, 150], scroll: [0, 0], doc: [300, 150], dpr: 1, zoom: 1 };
  const reads = async (n: number) => {
    let count = 0;
    const element = () => ({
      get b() {
        count++;
        return [0, 0, 300, 150];
      },
      i: [0, 0, 0, 0],
    });
    const field = { b: [10, 10, 200, 30], v: "x", t: "password", a: "", n: "", i: "" };
    const base = { unchecked: false, overflow: false, bent: false };
    const mainRead = { ...base, ...view, fields: [], frames: Array.from({ length: n }, element), view: [600, 500] };
    const childRead = { ...base, ...view, fields: [field], frames: [] };
    class StandInFrame {
      constructor(readonly parent?: StandInFrame) {}
      parentFrame() {
        return this.parent ?? null;
      }
      isDetached() {
        return false;
      }
      async evaluate() {
        return this.parent ? childRead : mainRead;
      }
      locator() {
        return { boundingBox: async () => ({ x: 0, y: 0, width: 300, height: 150 }) };
      }
      async frameElement() {
        return { boundingBox: async () => ({ x: 0, y: 0, width: 300, height: 150 }), dispose: async () => {} };
      }
    }
    const main = new StandInFrame();
    const frames = [main, ...Array.from({ length: n }, () => new StandInFrame(main))];
    class StandInPage {
      mainFrame() {
        return main;
      }
      frames() {
        return frames;
      }
      async screenshot() {
        return Buffer.alloc(0);
      }
      async pdf() {
        return Buffer.alloc(0);
      }
    }
    const page = new StandInPage() as unknown as Page;
    coverCaptures(page, { check: () => {}, hides: () => false });
    expect(await capturesPlainly(page)).toBe(false);
    return count;
  };
  const counts = [await reads(100), await reads(200), await reads(400)];
  expect(counts[2]!).toBeLessThan(8 * 400);
  expect(counts[2]! / counts[0]!).toBeLessThan(6);
});

it("paints 20000 overlapping boxes the size of the image in bounded time", () => {
  const width = 1920;
  const height = 1080;
  const image = PNG.sync.write({ width, height, data: Buffer.alloc(width * height * 4, 255) });
  const boxes = Array.from({ length: 20_000 }, (_, i) => ({ x: -(i % 7), y: -(i % 5), w: width + 10, h: height + 10 }));
  const start = performance.now();
  const out = painted(image, boxes, undefined);
  expect(performance.now() - start).toBeLessThan(5_000);
  const png = PNG.sync.read(out.image);
  expect(coveredIn(png, { x: 0, y: 0, width, height })).toBe(true);
  expect(cornersIn(png, { x: 0, y: 0, width, height })).toBe(true);
});

it("reads a card number by its digits: 13 to 19, spaces or dashes between, passing Luhn", () => {
  for (const v of ["4111111111111111", "4111 1111 1111 1111", "5500-0000-0000-0004", "378282246310005"])
    expect(cardDigits(v), v).toBe(true);
  for (const v of ["4111 1111 1111 1112", "411111111111", "12345", "4111.1111.1111.1111", "card 4111111111111111", ""])
    expect(cardDigits(v), v).toBe(false);
});

/**
 * A page of one frame (600 by 400) whose read finds `fields`, with `kept` as the fields
 * browser_login filled: its screenshot is a white PNG, painted as a registered page's is.
 */
function keptPage(kept: () => KeptField[], fields: { b: number[]; v: string; t: string }[] = []) {
  const read = {
    fields: fields.map((f) => ({ ...f, a: "", n: "", i: "" })),
    frames: [],
    unchecked: false,
    overflow: false,
    bent: false,
    zoom: 1,
    root: [0, 0, 600, 400],
    view: [600, 400],
    scroll: [0, 0],
    doc: [600, 400],
    dpr: 1,
  };
  class StandInFrame {
    parentFrame() {
      return null;
    }
    isDetached() {
      return false;
    }
    async evaluate() {
      return read;
    }
  }
  const main = new StandInFrame();
  class StandInPage {
    mainFrame() {
      return main;
    }
    frames() {
      return [main];
    }
    async screenshot() {
      return PNG.sync.write({ width: 600, height: 400, data: Buffer.alloc(600 * 400 * 4, 255) });
    }
  }
  const page = new StandInPage() as unknown as Page;
  coverCaptures(page, { check: () => {}, hides: () => false, kept: () => kept() });
  return { page, main };
}
type StandInRect = { x: number; y: number; width: number; height: number } | null;
/** An element in `frame` drawn at `rect` (null: not rendered), in the page or removed from it. */
const element = (frame: unknown, rect: StandInRect, connected = true, disposed?: () => void) =>
  ({
    ownerFrame: async () => frame,
    evaluate: async () => connected,
    boundingBox: async () => rect,
    dispose: async () => disposed?.(),
  }) as unknown as ElementHandle;
/** A selector that finds `found` now. */
const finding = (...found: ElementHandle[]) => ({ elementHandles: async () => found }) as unknown as Locator;
/** A field browser_login filled: the nodes its fill went into, and what its selector finds now. */
const keptField = (nodes: ElementHandle[], locator: Locator = finding()): KeptField => ({ locator, nodes });
const detached = { isDetached: () => true };

it("covers the node a field browser_login filled went into, and what its selector finds now, where the browser draws them", async () => {
  const fields: KeptField[] = [];
  const { page, main } = keptPage(() => fields);
  // The selector finds nothing (a show-password toggle made the input text): the node is covered.
  fields.push(keptField([element(main, { x: 40, y: 50, width: 200, height: 30 })]));
  // No node is known: what the selector finds is covered.
  fields.push(keptField([], finding(element(main, { x: 40, y: 150, width: 200, height: 30 }))));
  const png = PNG.sync.read(await page.screenshot());
  for (const y of [50, 150]) {
    expect(cornersIn(png, { x: 40, y, width: 200, height: 30 }), `y ${y}`).toBe(true);
    expect(coveredIn(png, { x: 40, y, width: 200, height: 30 }), `y ${y}`).toBe(true);
  }
  expect(coveredIn(png, { x: 300, y: 250, width: 100, height: 30 })).toBe(false);
  expect(takeCovered(page)).toEqual(["hidden value", "hidden value"]);
  expect(await capturesPlainly(page)).toBe(false);
});

it("counts a filled field once when the read of the page's fields covers it already, and covers no node that is not rendered", async () => {
  const fields: KeptField[] = [];
  const { page, main } = keptPage(() => fields, [{ b: [40, 50, 200, 30], v: "x", t: "password" }]);
  const box = { x: 40.4, y: 50.4, width: 199, height: 29 };
  fields.push(keptField([element(main, box)], finding(element(main, box))), keptField([element(main, null)]));
  await page.screenshot();
  expect(takeCovered(page)).toEqual(["password"]);
});

it("covers nothing of a field whose nodes went with their frame, and refuses nothing for it", async () => {
  const fields: KeptField[] = [];
  const { page } = keptPage(() => fields);
  // A sign-in frame the page removed: its nodes are gone, and its selector rejects at once.
  fields.push(
    keptField([element(detached, { x: 40, y: 50, width: 200, height: 30 })], {
      elementHandles: () => Promise.reject(new Error("Frame was detached")),
    } as unknown as Locator),
  );
  const png = PNG.sync.read(await page.screenshot());
  expect(coveredIn(png, { x: 40, y: 50, width: 200, height: 30 })).toBe(false);
  expect(takeCovered(page)).toBeUndefined();
  expect(await capturesPlainly(page)).toBe(true);
});

it("covers nothing of the fields a sign-in removed from the page in the same document, and takes the screenshot", async () => {
  const fields: KeptField[] = [];
  const { page, main } = keptPage(() => fields);
  // The form is gone after the sign-in: its nodes left the page, and the selectors find none.
  for (const y of [50, 100, 150]) fields.push(keptField([element(main, { x: 40, y, width: 200, height: 30 }, false)]));
  const png = PNG.sync.read(await page.screenshot());
  for (const y of [50, 100, 150]) expect(coveredIn(png, { x: 40, y, width: 200, height: 30 }), `y ${y}`).toBe(false);
  expect(takeCovered(page)).toBeUndefined();
  expect(await capturesPlainly(page)).toBe(true);
});

it("refuses a screenshot when a field browser_login filled cannot be read in time", async () => {
  const fields: KeptField[] = [];
  const { page } = keptPage(() => fields);
  fields.push(
    keptField([], { elementHandles: () => Promise.reject(new Error("not answering")) } as unknown as Locator),
  );
  await expect(page.screenshot()).rejects.toThrow(KEPT_REFUSAL);
  fields.splice(0, 1, keptField([], { elementHandles: () => new Promise(() => {}) } as unknown as Locator));
  await expect(page.screenshot()).rejects.toThrow(KEPT_REFUSAL);
  expect(await capturesPlainly(page)).toBe(false);
  fields.length = 0;
  await expect(page.screenshot()).resolves.toBeInstanceOf(Buffer);
});

it("disposes of the elements a selector finds after the screenshot stopped waiting for them", async () => {
  const fields: KeptField[] = [];
  const { page, main } = keptPage(() => fields);
  let disposed = false;
  const late = element(main, { x: 40, y: 50, width: 200, height: 30 }, true, () => {
    disposed = true;
  });
  fields.push(
    keptField([], {
      elementHandles: () => new Promise((resolve) => setTimeout(resolve, 2_300, [late])),
    } as unknown as Locator),
  );
  await expect(page.screenshot()).rejects.toThrow(KEPT_REFUSAL);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(disposed).toBe(true);
});
