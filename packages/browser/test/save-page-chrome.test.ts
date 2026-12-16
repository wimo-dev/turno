import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { vaultAdd } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { htmlPages } from "./helpers/html-pages.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** browser_save_page on a real Google Chrome, through the server dist/. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const [USERNAME, LATE] = ["saver.vault@example.com", "Hj7KpQ2wX9zR4mN8"];

/** A server on a sandbox (`args` after the binary); `save(url)` opens and saves a page, and gives what it wrote. */
async function serve(args: string[], prepare?: (sb: Sandbox) => Promise<void>) {
  const [sb, pages] = [sandbox(), await htmlPages()];
  fakeSecretStore(sb);
  await prepare?.(sb);
  const [env, out] = [sb.env as Record<string, string>, join(sb.home, "out")];
  const command = { command: process.execPath, env, cwd: sb.home };
  const transport = new StdioClientTransport({ ...command, args: [bin, "--headless", "--output-dir", out, ...args] });
  const client = new Client({ name: "save-page-chrome", version: "0.0.0" });
  onTestFinished(async () => {
    await client.close();
    await Promise.all([pages.close(), stopSandboxProcesses(sb.home)]);
    sb.cleanup();
  });
  await client.connect(transport);
  return async (html: string, wait = 0) => {
    await client.callTool({ name: "browser_navigate", arguments: { url: pages.url(html) } });
    await new Promise((r) => setTimeout(r, wait));
    const res = await client.callTool({ name: "browser_save_page", arguments: { label: "account" } });
    const text = (res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
    expect(res.isError, text).toBeFalsy();
    const dir = /^Folder: (.+)$/m.exec(text)?.[1] ?? "";
    return { text, dir, files: readdirSync(dir).sort(), html: readFileSync(join(dir, "page.html"), "utf8") };
  };
}

describe.skipIf(reason !== undefined)(reason ? `save page (skipped: ${reason})` : "save page", () => {
  it("writes a screenshot, the HTML with the vault's values and a late cookie masked, and a PDF", async () => {
    const save = await serve(["--identity", "saver"], async (sb) => {
      addIdentity("saver", sb.env);
      const entry = { urls: ["http://127.0.0.1/"], username: USERNAME, password: "Sav3-pa55" };
      await vaultAdd("saver", "local", entry, { env: sb.env });
    });
    // A cookie set after the last call, shown in the page too.
    const late = `setTimeout(() => { document.cookie = "late=${LATE}"; document.body.dataset.late = "${LATE}"; }, 300)`;
    const { dir, files, html } = await save(
      `<h1>Hello</h1><p>Signed in as ${USERNAME}</p><script>${late}</script>`,
      1_000,
    );
    expect([dir, files]).toEqual([
      expect.stringMatching(/out[/\\]page-[\dT-]+Z-account$/),
      ["page.html", "page.pdf", "screenshot.png"],
    ]);
    expect([html.includes("<h1>Hello</h1>"), html.includes("[vault: ")]).toEqual([true, true]);
    expect(
      [USERNAME, LATE].filter((v) => html.includes(v)),
      "values in the saved HTML",
    ).toEqual([]);
    expect(readFileSync(join(dir, "screenshot.png")).subarray(1, 4).toString()).toBe("PNG");
    expect(readFileSync(join(dir, "page.pdf")).subarray(0, 5).toString()).toBe("%PDF-");
  }, 90_000);

  it("without an identity masks a URL's token too, and without the pdf capability writes no PDF", async () => {
    const { text, files, html } = await (await serve(["--caps", "network"]))(`<a href="/next?token=${LATE}">next</a>`);
    expect([html.includes(LATE), files]).toEqual([false, ["page.html", "screenshot.png"]]);
    expect(text).toContain("PDF: not saved: the server's pdf capability is off");
  }, 90_000);
});
