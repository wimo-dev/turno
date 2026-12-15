import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { htmlPages } from "./helpers/html-pages.js";
import { sandbox } from "./helpers/sandbox.js";

/** A link that never holds still, on a real Google Chrome through the server dist/: the error names where it goes, masked. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const TOKEN = "tok_live_9f8e7d6c5b4a";
// It slides all the time and jumps away once the pointer is over it, so the one click lands beside it.
const JUMPS = `<style>@keyframes s{to{transform:translateX(40px)}} a{display:inline-block;padding:10px;animation:s .4s linear infinite alternate} a:hover{margin-left:400px}</style><p>Next step</p><a id="go" href="/next?step=2&token=${TOKEN}">Continue</a>`;

describe.skipIf(reason !== undefined)(reason ? `moving link (skipped: ${reason})` : "moving link", () => {
  it("says a link kept moving and names its address with the token masked", async () => {
    const [sb, pages] = [sandbox(), await htmlPages()];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--headless", "--timeout-action", "1500", "--user-data-dir", join(sb.home, "profile")],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "moving-link", version: "0.0.0" });
    onTestFinished(async () => {
      await client.close();
      await Promise.all([pages.close(), stopSandboxProcesses(sb.home)]);
      sb.cleanup();
    });
    await client.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      return (res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
    };
    await call("browser_navigate", { url: pages.url(JUMPS) });
    const ref = /link "Continue" \[ref=(\w+)\]/.exec(await call("browser_snapshot", {}))?.[1];
    const clicked = await call("browser_click", { target: ref });
    expect(clicked).toMatch(
      /^### Error\nELEMENT_NOT_STABLE: link "Continue" \(a#go\), \w+ \(a link to http:\/\/127\.0\.0\.1:\d+\/next\?step=2&token=\[masked:[\w-]+\]\) kept moving/,
    );
    expect(clicked).not.toContain(TOKEN);
  }, 60_000);
});
