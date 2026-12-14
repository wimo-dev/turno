import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { htmlPages } from "./helpers/html-pages.js";
import { sandbox } from "./helpers/sandbox.js";

/** What counts as covering a click's target, on a real Google Chrome through the server dist/. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const CLICKED = `onclick="document.title='clicked'"`;
// A floating label over its own field, as many sign-up forms draw it.
const LABEL = `<div style="position:relative;width:240px"><input id="go" ${CLICKED} style="height:48px;width:240px">
<label for="go" style="position:absolute;inset:0;padding:14px;background:#fff">Email</label></div>`;
// An unrelated overlay, and one a form draws over its button.
const OVERLAY = `<button id="go" ${CLICKED}>Continue</button>
<div role="dialog" aria-label="Notice" style="position:absolute;inset:0;background:#fff">Notice</div>`;
const AFTER = `<style>form::after{content:"";position:absolute;inset:0}</style>
<form style="position:relative"><button id="go" type="button" ${CLICKED}>Continue</button></form>`;
// The field's own label with something else to click at its middle: a link, a field it wraps.
const OWN = `<div style="position:relative;width:240px"><input id="go" ${CLICKED} style="height:48px;width:240px">
<label for="go" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:#fff"`;
const LINKED = `${OWN}><a href="#terms">terms</a></label></div>`;
const WRAPPED = `${OWN}><input id="other" style="width:120px"></label></div>`;
// A label whose own script keeps the click.
const KEPT = `${OWN} onclick="event.preventDefault(); document.title='panel'">Email</label></div>`;
// The floating label and its field inside a shadow root.
const SHADOW = `<div><template shadowrootmode="open">${LABEL}</template></div>`;

describe.skipIf(reason !== undefined)(reason ? `click covers (skipped: ${reason})` : "click covers", () => {
  it("clicks through a field's own label, and refuses any other cover", async () => {
    const sb = sandbox();
    const pages = await htmlPages();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--headless", "--timeout-action", "1500", "--user-data-dir", join(sb.home, "profile")],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "click-cover", version: "0.0.0" });
    onTestFinished(async () => {
      await client.close();
      await Promise.all([pages.close(), stopSandboxProcesses(sb.home)]);
      sb.cleanup();
    });
    await client.connect(transport);
    const text = (res: unknown) => (res as { content: { text?: string }[] }).content[0]?.text ?? "";
    const evaluate = async (fn: string) =>
      /"(.*)"/.exec(text(await client.callTool({ name: "browser_evaluate", arguments: { function: fn } })))?.[1] ?? "";
    // What the click answered (its first word or code), then the page's title, hash and focused field.
    const click = async (html: string) => {
      await client.callTool({ name: "browser_navigate", arguments: { url: pages.url(html) } });
      const res = text(await client.callTool({ name: "browser_click", arguments: { target: "#go" } }));
      const page = await evaluate("() => `${document.title}${location.hash} ${document.activeElement.id}`");
      return `${/ELEMENT_\w+|Clicked|Pressed/.exec(res)?.[0] ?? "ran"} ${page}`.trim();
    };
    // A button under its own label, in a form that posts to a page titled "sent".
    const posting = `<form method="post" action="${pages.url("<title>sent</title>")}"><div style="position:relative">
<button id="go">Pay</button><label for="go" style="position:absolute;inset:0;background:#fff">Pay</label></div></form>`;
    const seen: string[] = [];
    for (const html of [LABEL, OVERLAY, AFTER, LINKED, WRAPPED, KEPT, posting, SHADOW]) seen.push(await click(html));
    expect(seen).toEqual([
      "Clicked clicked go",
      ...Array(4).fill("ELEMENT_COVERED"),
      "Pressed panel",
      expect.stringMatching(/^(Clicked|Pressed) sent/),
      "Clicked clicked",
    ]);
  }, 60_000);
});
