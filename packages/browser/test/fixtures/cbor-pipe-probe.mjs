// Starts Google Chrome through patchright-core and runs the same protocol traffic each time, then
// prints what it got back. With PROBE_PATCHED=1 the driver loads with the cbor-pipe patch applied,
// as turno-browser's own entry points load it. Arguments: the package's dist folder, then
// optionally the executable to launch instead of the Chrome channel.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, executable] = process.argv.slice(2);
const { driverHookState, installDriverHook } = await import(pathToFileURL(join(dist, "driver-patches", "hook.js")).href);
const { DRIVER_PATCHES } = await import(pathToFileURL(join(dist, "driver-patches", "index.js")).href);
let argument;
if (process.env.PROBE_PATCHED === "1") {
  installDriverHook(DRIVER_PATCHES.filter((p) => p.id === "cbor-pipe"));
  const runtime = globalThis[Symbol.for("turno-browser.cbor-pipe")];
  const choose = runtime.argument;
  runtime.argument = (path) => (argument = choose(path));
}
const require = createRequire(join(dist, "..", "package.json"));
const { chromium } = require("patchright-core");

const out = { patch: driverHookState().outcomes, argument: undefined, results: [] };
const started = performance.now();
let browser;
try {
  browser = await chromium.launch(executable ? { executablePath: executable, headless: true } : { channel: "chrome", headless: true });
  out.launchMs = Math.round(performance.now() - started);
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><title>t</title><h1>Ünïcødé ☃ 𝄞 \u0000x</h1><p id="p">${"word ".repeat(2000)}</p>
    <button>Save</button><input value="naïve">`);
  const record = (value) => out.results.push(value);
  record(await page.title());
  record(await page.evaluate(() => document.querySelector("h1").textContent));
  record(await page.evaluate(() => ({ n: 1.5, big: 2 ** 53, neg: -0, nan: Number.NaN, inf: Infinity, nested: [[[{ a: [] }]]], s: "\ud800" })));
  record(await page.evaluate(() => "x".repeat(3_000_000).length));
  record((await page.evaluate(() => "é".repeat(200_000))).length);
  record(await page.evaluate(() => { let d = []; for (let i = 0; i < 250; i++) d = [d]; return JSON.stringify(d).length; }));
  record(await page.getByRole("button", { name: "Save" }).count());
  record(await page.locator("input").inputValue());
  // Screenshots are the traffic's binary fields (base64 on the wire). The full page's PNG head is its
  // signature, width and height; the corner is the body's blank margin, the same pixels every run,
  // so its bytes are compared whole through their digest.
  const shot = await page.screenshot();
  record([shot.subarray(0, 24).toString("hex"), shot.length > 24]);
  const corner = await page.screenshot({ clip: { x: 0, y: 0, width: 8, height: 8 } });
  record([corner.length, createHash("sha256").update(corner).digest("hex")]);
  record((await page.accessibility?.snapshot?.())?.role ?? "no snapshot api");
  const session = await page.context().newCDPSession(page);
  record(Object.keys(await session.send("Runtime.evaluate", { expression: "1+1", returnByValue: true })));
  record(await session.send("Runtime.evaluate", { expression: "[1,'two',{three:3}]", returnByValue: true }).then((r) => r.result.value));
} catch (error) {
  out.error = String(error.message).split("\n")[0];
  out.failMs = Math.round(performance.now() - started);
} finally {
  out.argument = await argument;
  await browser?.close().catch(() => {});
}
process.stdout.write(JSON.stringify(out));
