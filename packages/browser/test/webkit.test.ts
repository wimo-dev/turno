import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { writeIdentitySettings } from "../src/settings.js";
import { sandbox } from "./helpers/sandbox.js";

const bin = fileURLToPath(new URL("../dist/bin/mcp.js", import.meta.url));
const fixture = `<!doctype html><title>WebKit fixture</title>
  <h1>WebKit fixture</h1>
  <button id="press" onclick="document.querySelector('#state').textContent='Clicked'">Press</button>
  <p id="state" aria-live="polite">Waiting</p>
  <label>Name <input id="name" oninput="document.querySelector('#typed').textContent=this.value"></label>
  <p id="typed"></p>`;

it.skipIf(!process.env.TURNO_TEST_WEBKIT_CACHE).each(["flag", "environment", "identity"])(
  "navigates, snapshots, clicks, types, reads and captures an image using %s selection",
  async (selection) => {
    const sb = sandbox();
    const server = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(fixture));
    const env = { ...sb.env };
    for (const key of [
      "TURNO_PLAYWRIGHT_CORE",
      "PLAYWRIGHT_BROWSERS_PATH",
      "PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS",
      "LD_LIBRARY_PATH",
      "GST_PLUGIN_PATH",
      "GST_PLUGIN_SCANNER",
      "XDG_DATA_DIRS",
    ]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    env.XDG_CACHE_HOME = process.env.TURNO_TEST_WEBKIT_CACHE;
    const args = [bin, "--headless"];
    if (selection === "flag") args.push("--engine", "webkit");
    if (selection === "environment") env.TURNO_BROWSER_WEBKIT = "on";
    if (selection === "identity") {
      writeIdentitySettings("work", { engine: "webkit" }, env);
      args.push("--identity", "work", "--isolated");
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      env: env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "webkit-fixture", version: "0.0.0" });
    let serverNotes = "";
    transport.stderr?.on("data", (data: Buffer) => {
      serverNotes += data.toString();
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as { port: number };
      await client.connect(transport);
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15_000 });
        const content = result.content as { type: string; text?: string; data?: string }[];
        const text = content.map((item) => item.text ?? "").join("\n");
        expect(result.isError, `${name}: ${text}\n${serverNotes}`).not.toBe(true);
        return { content, text };
      };
      await call("browser_navigate", { url: `http://127.0.0.1:${address.port}` });
      expect((await call("browser_snapshot")).text).toContain('button "Press"');
      await call("browser_click", { target: "#press" });
      await call("browser_type", { target: "#name", text: "Fixture text" });
      const read = await call("browser_read", { text: true });
      expect(read.text).toContain("Clicked");
      expect(read.text).toContain("Fixture text");
      const screenshot = await call("browser_take_screenshot", { type: "png" });
      expect(screenshot.content.find((item) => item.type === "image")?.data).toMatch(/^iVBORw0KGgo/);
      await call("browser_close");
      console.log(`WebKit ${selection}: navigate, snapshot, click, type, read and screenshot passed`);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      sb.cleanup();
    }
  },
  50_000,
);
