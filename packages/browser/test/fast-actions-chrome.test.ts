import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { htmlPages } from "./helpers/html-pages.js";
import { sandbox } from "./helpers/sandbox.js";

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
describe.skipIf(reason !== undefined)("action modes", () => {
  for (const mode of ["off", "on"]) {
    it(`clicks, types, fills and selects with fast actions ${mode}`, async () => {
      const sb = sandbox();
      const pages = await htmlPages();
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "--headless", "--fast-actions", mode, "--user-data-dir", join(sb.home, "profile")],
        env: sb.env as Record<string, string>,
        cwd: sb.home,
        stderr: "pipe",
      });
      const client = new Client({ name: "actions", version: "0.0.0" });
      onTestFinished(async () => {
        await client.close();
        await Promise.all([pages.close(), stopSandboxProcesses(sb.home)]);
        sb.cleanup();
      });
      await client.connect(transport);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        return result;
      };
      await call("browser_navigate", {
        url: pages.url(
          '<input id="a"><input id="b"><select id="s"><option>One</option><option>Two</option></select><button id="c" onclick="document.title=\'done\'">Go</button>',
        ),
      });
      await call("browser_type", { target: "#a", text: "Alpha" });
      await call("browser_fill_form", { fields: [{ name: "B", type: "textbox", target: "#b", value: "Beta" }] });
      await call("browser_select_option", { target: "#s", values: ["Two"] });
      await call("browser_click", { target: "#c" });
      const result = await call("browser_evaluate", { function: "() => [a.value, b.value, s.value, document.title]" });
      expect(JSON.stringify(result.content)).toContain("Alpha");
      expect(JSON.stringify(result.content)).toContain("Beta");
      expect(JSON.stringify(result.content)).toContain("Two");
      expect(JSON.stringify(result.content)).toContain("done");
    }, 60_000);
  }
});
