import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { saveFolderName } from "../src/save-page.js";
import { vaultAdd } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { htmlPages } from "./helpers/html-pages.js";
import { sandbox } from "./helpers/sandbox.js";

/** browser_save_page on a real Google Chrome, through the server dist/. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const USERNAME = "saver.vault@example.com";

it("names a save's folder by its time and label", () => {
  const at = new Date("2026-12-16T22:05:42.773Z");
  expect(saveFolderName(at)).toBe("page-2026-12-16T22-05-42-773Z");
  expect(saveFolderName(at, "after-login")).toBe("page-2026-12-16T22-05-42-773Z-after-login");
});

describe.skipIf(reason !== undefined)(reason ? `save page (skipped: ${reason})` : "save page", () => {
  it("writes a screenshot, the HTML with the vault's values masked, and a PDF into one new folder", async () => {
    const [sb, pages] = [sandbox(), await htmlPages()];
    fakeSecretStore(sb);
    const url = pages.url(`<title>Account</title><h1>Hello</h1><p>Signed in as ${USERNAME}</p>`);
    addIdentity("saver", sb.env);
    await vaultAdd("saver", "local", { urls: [url], username: USERNAME, password: "Sav3-pa55" }, { env: sb.env });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--identity", "saver", "--headless", "--output-dir", join(sb.home, "out")],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "save-page-chrome", version: "0.0.0" });
    onTestFinished(async () => {
      await client.close();
      await Promise.all([pages.close(), stopSandboxProcesses(sb.home)]);
      sb.cleanup();
    });
    await client.connect(transport);
    await client.callTool({ name: "browser_navigate", arguments: { url } });
    const res = await client.callTool({ name: "browser_save_page", arguments: { label: "account" } });
    const text = (res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
    expect(res.isError, text).toBeFalsy();
    const dir = /^Folder: (.+)$/m.exec(text)?.[1] ?? "";
    expect(dir).toMatch(/out[/\\]page-[\dT-]+Z-account$/);
    expect(readdirSync(dir).sort()).toEqual(["page.html", "page.pdf", "screenshot.png"]);
    const html = readFileSync(join(dir, "page.html"), "utf8");
    expect(html).toContain("<h1>Hello</h1>");
    expect(html.includes(USERNAME), "vault value in the saved HTML").toBe(false);
    expect(html).toContain("[vault: ");
    expect(readFileSync(join(dir, "screenshot.png")).subarray(1, 4).toString()).toBe("PNG");
    expect(readFileSync(join(dir, "page.pdf")).subarray(0, 5).toString()).toBe("%PDF-");
  }, 90_000);
});
