import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addIdentity, identityDir } from "../src/identities.js";
import { identityStateDir } from "../src/ids.js";
import { writeIdentitySettings } from "../src/settings.js";
import { windowColorOf } from "../src/window-color.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** identity.json `windowColor` on a real Chrome, through the built server: on and off both start. */

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

/** Starts a server for `id`, opens a page, closes Chrome; what the call said and the server logged. */
async function start(id: string): Promise<{ text: string; logs: string }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  let logs = "";
  transport.stderr?.on("data", (d) => (logs += d));
  const client = new Client({ name: "window-color", version: "0.0.0" });
  await client.connect(transport);
  const res = await client.callTool({ name: "browser_navigate", arguments: { url: "data:text/html,<p>hi</p>" } });
  await transport.close();
  await stopSandboxProcesses(sb.home);
  return { text: (res as { content: { text?: string }[] }).content.map((c) => c.text ?? "").join("\n"), logs };
}

const theme = () => {
  const prefs = JSON.parse(readFileSync(join(identityDir("own", sb.env), "Default", "Preferences"), "utf8"));
  return [prefs.browser?.theme?.user_color2, prefs.extensions?.theme?.id];
};

const record = () => join(identityStateDir("own", sb.env), "window-color.json");

describe.skipIf(reason !== undefined)(
  reason ? `window color on real Chrome (skipped: ${reason})` : "window color on real Chrome",
  () => {
    it("starts with the setting on, Chrome keeps the color, and starts again with it off and the color gone", async () => {
      addIdentity("own", sb.env);
      writeIdentitySettings("own", { windowColor: true }, sb.env);
      const on = await start("own");
      expect(on.text).not.toMatch(/Error/);
      expect(on.logs).not.toMatch(/window|theme color/);
      expect(theme()).toEqual([windowColorOf("own").userColor, "user_color_theme_id"]);
      expect(existsSync(record())).toBe(true);

      writeIdentitySettings("own", { windowColor: null }, sb.env);
      const off = await start("own");
      expect(off.text).not.toMatch(/Error/);
      expect(theme()).toEqual([undefined, undefined]);
      expect(existsSync(record())).toBe(false);
    }, 90_000);
  },
);
