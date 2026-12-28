import { readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";
import { startXvfb, xvfbMissing } from "./helpers/xvfb.js";

/**
 * The automatic pause for the person's input, through the built server with a Chrome window (on a
 * virtual display): a page that moves the focus into a frame on its own, as a hover card with a
 * frame does after the hover, does not hold the agent's next call; nor does the agent's own click
 * inside a frame of another site.
 */

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable() ?? xvfbMissing();

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

/** A user list whose links open a card after `delay` ms, holding a frame that focuses its button once loaded. */
const HOVER_CARD = `<!doctype html><title>Users</title>
<style>body { font: 18px sans-serif; margin: 72px } li { margin: 24px 0 } a { display: inline-block; padding: 12px 24px }
.card { position: fixed; width: 260px; padding: 16px; border: 1px solid }</style>
<ul><li><a href="#ada">Ada Example</a></li><li><a href="#bea">Bea Example</a></li></ul>
<script>
  const delay = 650;
  let timer, card;
  const closeCard = () => { clearTimeout(timer); card?.remove(); card = undefined; };
  const openCard = (link) => {
    const b = link.getBoundingClientRect();
    card = document.createElement("div");
    card.className = "card";
    card.style.left = b.right + 24 + "px";
    card.style.top = b.top + "px";
    card.textContent = "Profile card for " + link.textContent;
    const frame = document.createElement("iframe");
    frame.title = "Profile details";
    frame.srcdoc = '<button id="details">Profile details</button>';
    frame.addEventListener("load", () => frame.contentDocument.getElementById("details").focus(), { once: true });
    card.append(frame);
    document.body.append(card);
  };
  for (const link of document.querySelectorAll("a")) {
    link.addEventListener("mouseover", () => { closeCard(); timer = setTimeout(() => openCard(link), delay); });
    link.addEventListener("mouseout", closeCard);
  }
</script>`;

async function serve(handler: (path: string) => string, host: string): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/favicon.ico") return void res.end();
    res.setHeader("content-type", "text/html");
    res.end(handler(path));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => new Promise<void>((r) => server.close(() => r())));
  return { url: `http://${host}:${(server.address() as { port: number }).port}`, server };
}

async function start(presence: "off" | "visual", display: string): Promise<Client> {
  addIdentity("work", sb.env);
  writeIdentitySettings("work", { presence }, sb.env);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "work", "--browser", "chrome"],
    env: { ...sb.env, DISPLAY: display } as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "page-activity-frames", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  // A long snapshot comes as a file the answer links to.
  const linked = text.match(/^- \[Snapshot\]\((\.playwright-mcp\/[\w.-]+\.yml)\)$/m)?.[1];
  const page = linked ? readFileSync(join(sb.home, linked), "utf8") : text;
  return { text, page, isError: res.isError === true };
}

function refOf(text: string, role: string, name: string): string {
  const line = text.split("\n").find((l) => l.includes(`${role} "${name}"`));
  const ref = line?.match(/\[ref=([^\]]+)\]/)?.[1];
  if (!ref) throw new Error(`no ref for ${role} "${name}" in:\n${text}`);
  return ref;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NOT_RUN = /was not run/;

describe.skipIf(reason)(
  `the person's input and frames in a Chrome window${reason ? ` (skipped: ${reason})` : ""}`,
  () => {
    for (const presence of ["off", "visual"] as const) {
      it(`runs the call after a hover card focused its frame, at presence ${presence}`, async () => {
        const x = await startXvfb();
        onTestFinished(() => x.stop());
        const site = await serve(() => HOVER_CARD, "127.0.0.1");
        const client = await start(presence, x.display);
        const nav = await call(client, "browser_navigate", { url: `${site.url}/` });
        expect(nav.isError, nav.text).toBe(false);
        const snap = await call(client, "browser_snapshot");
        const ada = refOf(snap.page, "link", "Ada Example");
        const bea = refOf(snap.page, "link", "Bea Example");
        const first = await call(client, "browser_hover", { target: ada });
        expect(first.isError, first.text).toBe(false);
        // Past the card's delay, its frame's load and the focus it moves there.
        await pause(1_500);
        const second = await call(client, "browser_hover", { target: bea });
        expect(second.text).not.toMatch(NOT_RUN);
        expect(second.isError, second.text).toBe(false);
        await pause(1_500);
        const closed = await call(client, "browser_close");
        expect(closed.text).not.toMatch(NOT_RUN);
        expect(closed.isError, closed.text).toBe(false);
      }, 120_000);
    }

    it("does not take the agent's own click inside a frame of another site for the person's", async () => {
      const x = await startXvfb();
      onTestFinished(() => x.stop());
      const inner = await serve(() => "<button onclick=\"this.textContent = 'pressed'\">Inside</button>", "localhost");
      const site = await serve(
        () => `<title>Framed</title><button>Top</button><iframe src="${inner.url}/" title="Other site"></iframe>`,
        "127.0.0.1",
      );
      const client = await start("off", x.display);
      expect((await call(client, "browser_navigate", { url: `${site.url}/` })).isError).toBe(false);
      const snap = await call(client, "browser_snapshot");
      const clicked = await call(client, "browser_click", { target: refOf(snap.page, "button", "Inside") });
      expect(clicked.isError, clicked.text).toBe(false);
      await pause(1_500);
      const next = await call(client, "browser_hover", { target: refOf(snap.page, "button", "Top") });
      expect(next.text).not.toMatch(NOT_RUN);
      expect(next.isError, next.text).toBe(false);
      const after = await call(client, "browser_snapshot");
      expect(after.page).toContain('button "pressed"');
    }, 120_000);
  },
);
