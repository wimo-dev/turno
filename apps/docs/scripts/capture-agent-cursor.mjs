import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux") {
  console.log("Skipping agent cursor capture: it runs on Linux, under Xvfb.");
  process.exit(0);
}
const dist = new URL("../../../packages/browser/dist/", import.meta.url);
if (!existsSync(new URL("agent-cursor.js", dist))) {
  console.error("Build the workspace first: pnpm build");
  process.exit(1);
}
const { AgentCursor, presenceCursorOptions } = await import(new URL("agent-cursor.js", dist).href);
const { paletteOf } = await import(new URL("presence.js", dist).href);
const { findXvfb, startVirtualDisplay } = await import(new URL("virtual-display.js", dist).href);

const require = createRequire(new URL("../../../packages/browser/package.json", import.meta.url));
const { chromium } = require("patchright-core");
const output = fileURLToPath(new URL("../public/browser-agent-cursor.png", import.meta.url));
const viewport = { width: 680, height: 340 };
const fixture = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Edit draft</title>
<style>
  * { box-sizing: border-box }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f2f3f4;
    font: 16px Arial, sans-serif; color: #202733; }
  main { width: 472px; padding: 26px 30px; background: white; border: 1px solid #d6d9de; border-radius: 12px; }
  h1 { margin: 0 0 20px; font-size: 25px; letter-spacing: -.6px; }
  label { display: block; font-weight: 600; font-size: 14px; }
  input { display: block; width: 100%; margin: 7px 0 20px; padding: 10px 12px; border: 1px solid #aab2bd;
    border-radius: 6px; color: inherit; background: white; font: inherit; }
  button { display: block; margin-left: auto; padding: 10px 22px; border: 0; border-radius: 5px;
    color: white; background: #283346; font: 600 15px Arial, sans-serif; }
</style>
<main>
  <h1>Edit draft</h1>
  <label>Title<input value="Release notes"></label>
  <button>Save draft</button>
</main>
</html>`;

const xvfb = findXvfb();
if (!xvfb) {
  console.log("Skipping agent cursor capture: Xvfb is missing.");
  process.exit(0);
}

const display = await startVirtualDisplay({ xvfb });
const server = createServer((req, res) => {
  if (req.url !== "/") return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(fixture);
});
let browser;
// On a signal, close Chrome, the server and the display before exiting, so no Xvfb or cookie
// folder is left behind. patchright's own handlers are off (below): they exit before the finally.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(signal, async () => {
    await browser?.close().catch(() => {});
    server.close();
    display.stop();
    process.exit(130);
  });
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium
    .launch({
      channel: "chrome",
      headless: false,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      env: { ...process.env, DISPLAY: display.display, XAUTHORITY: display.xauthority },
      args: [
        "--ozone-platform=x11",
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      ],
    })
    .catch((error) => {
      throw new Error(`Google Chrome did not start; the capture needs it installed. ${error.message}`);
    });
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: "light" });
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.goto(origin);
  const cursor = new AgentCursor({
    identity: "work",
    title: "Claude Code",
    ...presenceCursorOptions("visual", paletteOf("work").colors),
  });

  const field = await page.getByRole("textbox", { name: "Title" }).boundingBox();
  const button = await page.getByRole("button", { name: "Save draft" }).boundingBox();
  assert(field && button, "The title and save button must both be visible.");
  await cursor.begin(page, "editor", "Codex");
  await cursor.place(page, { x: field.x + field.width / 2, y: field.y + field.height / 2 });
  await cursor.begin(page, "reviewer", "Claude Code");
  await cursor.place(page, { x: button.x + button.width - 12, y: button.y + button.height / 2 });
  await cursor.ring(page, button, "click");

  const report = cursor.reportOf(page);
  assert.equal(report?.state.badge, "work · Claude Code +1");
  assert.deepEqual(
    report.state.cursors.map((actor) => actor.label),
    ["Codex", "Claude"],
  );
  await page.screenshot({ path: output, animations: "disabled" });
  console.log(`Captured browser-agent-cursor.png (${viewport.width} x ${viewport.height}).`);
} finally {
  try {
    await browser?.close();
  } finally {
    server.close();
    display.stop();
  }
}
