import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { rememberExtensions } from "../src/extensions.js";
import { addIdentity, identityDir } from "../src/identities.js";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** identity.json `extensions` on a real Chrome, through the built server: a fixture marks each page. */

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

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

/** Fixture: a Manifest V3 extension whose content script marks the page it runs in. */
function markingExtension(name = "marker"): string {
  const dir = join(sb.home, name);
  mkdirSync(dir, { recursive: true });
  const content_scripts = [{ matches: ["<all_urls>"], js: ["mark.js"], run_at: "document_start" }];
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ manifest_version: 3, name: "marker", version: "1.0", content_scripts }),
  );
  writeFileSync(join(dir, "mark.js"), 'document.documentElement.dataset.ext = "marked";');
  return dir;
}

/** What the page at `url` says of the extension's mark, through a new server for `id`, and of `writes`. */
async function marked(id: string, url: string, writes: string[] = []): Promise<string> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  transport.stderr?.on("data", (d) => (logs += d));
  const client = new Client({ name: "extensions", version: "0.0.0" });
  await client.connect(transport);
  const opened = await client.callTool({ name: "browser_navigate", arguments: { url } });
  const read = "() => 'ext=' + (document.documentElement.dataset.ext ?? 'none')";
  const res = opened.isError
    ? opened
    : await client.callTool({ name: "browser_evaluate", arguments: { function: read } });
  const results = [res];
  for (const filename of writes)
    results.push(await client.callTool({ name: "browser_evaluate", arguments: { function: "() => 1", filename } }));
  return results.flatMap((r) => (r as { content: { text?: string }[] }).content.map((c) => c.text ?? "")).join("\n");
}

/** What the servers `marked` started wrote to stderr. */
let logs = "";

const restart = async () => {
  await running.pop()?.close();
  await stopSandboxProcesses(sb.home);
};

describe.skipIf(reason !== undefined)(
  reason ? `extensions on real Chrome (skipped: ${reason})` : "extensions on real Chrome",
  () => {
    it("loads the identity's extension at launch, none under a policy that turns them off, and fails on one that does not", async () => {
      const server: Server = createServer((_req, res) => res.end("<title>page</title><p>hello</p>"));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      onTestFinished(() => new Promise<void>((r) => server.close(() => r())));
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
      addIdentity("own", sb.env);
      writeIdentitySettings("own", { extensions: [markingExtension()] }, sb.env);
      addIdentity("other", sb.env);
      writeIdentitySettings("other", { extensions: [markingExtension("theirs")] }, sb.env);
      // One whose profile folder was deleted by hand keeps its identity.json, and its extensions.
      addIdentity("gone", sb.env);
      writeIdentitySettings("gone", { extensions: [markingExtension("left")] }, sb.env);
      rmSync(identityDir("gone", sb.env), { recursive: true });
      // A tool's file never lands in the extension's folder, directly or through a link to it.
      symlinkSync(join(sb.home, "marker"), join(sb.home, "alias"));
      // Another identity's extension is kept the same way.
      const others = ["theirs/manifest.json", "left/manifest.json"];
      const writes = await marked("own", url, ["marker/manifest.json", "alias/mark.js", ...others]);
      expect(writes).toContain("ext=marked");
      expect(writes.split("never reach inside an identity's own extensions")).toHaveLength(5);
      await restart();
      expect(await marked("own", url)).toContain("ext=marked");
      // Changed since it was set, it still loads, and the server's log says so.
      const dir = join(sb.home, "marker");
      rememberExtensions("own", sb.env, [dir], [dir]);
      writeFileSync(join(dir, "mark.js"), 'document.documentElement.dataset.ext = "marked"; // changed');
      await restart();
      expect(await marked("own", url)).toContain("ext=marked");
      expect(logs).toContain(`extension marker 1.0 (${dir}) changed since it was set: then marker 1.0, now marker 1.0`);

      await restart();
      writeIdentitySettings("own", { policy: { disabled: ["extensions"] } }, sb.env);
      expect(await marked("own", url)).toContain("ext=none");
      // One that does not load stops the launch, naming it.
      await restart();
      writeIdentitySettings("own", { policy: null, extensions: [join(sb.home, "gone")] }, sb.env);
      expect(await marked("own", url)).toContain("Chrome did not load the identity's extension gone");
    }, 90_000);

    it("loads an extension whose folder holds a broken link, a loop and an unreadable folder", async () => {
      const server: Server = createServer((_req, res) => res.end("<title>page</title><p>hello</p>"));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      onTestFinished(() => new Promise<void>((r) => server.close(() => r())));
      const dir = markingExtension();
      symlinkSync(join(dir, "nowhere"), join(dir, "broken"));
      symlinkSync(dir, join(dir, "loop"));
      mkdirSync(join(dir, "node_modules", "locked"), { recursive: true });
      chmodSync(join(dir, "node_modules", "locked"), 0o000);
      try {
        addIdentity("own", sb.env);
        writeIdentitySettings("own", { extensions: [dir] }, sb.env);
        rememberExtensions("own", sb.env, [dir], [dir]);
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
        logs = "";
        expect(await marked("own", url)).toContain("ext=marked");
        expect(logs).not.toMatch(/extension report failed|turno-browser-mcp: extension /);
      } finally {
        chmodSync(join(dir, "node_modules", "locked"), 0o700);
      }
    }, 90_000);
  },
);
