import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { htmlPages } from "./helpers/html-pages.js";
import { sandbox } from "./helpers/sandbox.js";

/** A read-only field on a real Google Chrome, through the server dist/: a click reaches it, typing does not. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
// A date field that opens its picker on a click, as many booking forms draw one.
const DATE = `<input id="date" readonly value="2026-01-01" onclick="document.title='picker'">`;
// The same field under an overlay that has nothing to do with it.
const UNDER = `${DATE}<div role="dialog" aria-label="Notice" style="position:absolute;inset:0;background:#fff"></div>`;

describe.skipIf(reason !== undefined)(reason ? `read-only field (skipped: ${reason})` : "read-only field", () => {
  it("clicks a read-only field, names what covers one, and refuses to type into it", async () => {
    const [sb, pages] = [sandbox(), await htmlPages()];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--headless", "--timeout-action", "1500", "--user-data-dir", join(sb.home, "profile")],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "click-readonly", version: "0.0.0" });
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
    await call("browser_navigate", { url: pages.url(DATE) });
    const clicked = await call("browser_click", { target: "#date" });
    expect(await call("browser_evaluate", { function: "() => document.title" }), clicked).toContain('"picker"');
    expect(await call("browser_type", { target: "#date", text: "2027" })).toMatch(/^### Error\nELEMENT_READONLY: /);
    // A click it cannot make says what is in the way, not that the field is read-only.
    await call("browser_navigate", { url: pages.url(UNDER) });
    expect(await call("browser_click", { target: "#date" })).toMatch(/^### Error\nELEMENT_COVERED: .* dialog "Notice"/);
  }, 60_000);
});
