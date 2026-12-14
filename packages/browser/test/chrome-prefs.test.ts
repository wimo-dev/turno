import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { quietPasswordServices } from "../src/chrome-prefs.js";
import { addIdentity, identityDir } from "../src/identities.js";
import { chromeUnavailable, sandboxProcesses, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
import { sandbox } from "./helpers/sandbox.js";

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const QUIET = { credentials_enable_service: false, profile: { password_manager_leak_detection: false } };

describe("Chrome's password preferences", () => {
  it("sets the two preferences in every profile folder and keeps every other key", () => {
    const dir = mkdtempSync(join(tmpdir(), "turno-prefs-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "Default"));
    const prefs = {
      credentials_enable_service: true,
      profile: { name: "Me" },
      browser: { has_seen_welcome_page: true },
    };
    writeFileSync(join(dir, "Default", "Preferences"), JSON.stringify(prefs));
    mkdirSync(join(dir, "Profile 1"));
    writeFileSync(join(dir, "Profile 1", "Preferences"), "{}");
    mkdirSync(join(dir, "Crashpad"));
    quietPasswordServices(dir);
    expect(read(join(dir, "Default", "Preferences"))).toEqual({
      ...prefs,
      ...QUIET,
      profile: { name: "Me", password_manager_leak_detection: false },
    });
    expect(read(join(dir, "Profile 1", "Preferences"))).toEqual(QUIET);
    expect(existsSync(join(dir, "Crashpad", "Preferences"))).toBe(false);
    // A file Chrome could not have written stops the launch, with what to do.
    for (const [content, why] of [
      ["[]", "it holds an array, not an object"],
      ["null", "it holds null, not an object"],
      ['"x"', "it holds a string, not an object"],
      ["{", "Expected property name"],
    ]) {
      writeFileSync(join(dir, "Default", "Preferences"), content!);
      expect(() => quietPasswordServices(dir)).toThrow(`Preferences cannot be used (${why}`);
      expect(() => quietPasswordServices(dir)).toThrow(/: move the file aside, and Chrome writes a new one/);
    }
  });
});

describe.skipIf(reason !== undefined)(`Chrome's password preferences${reason ? ` (skipped: ${reason})` : ""}`, () => {
  it("are set when an identity's Chrome starts, and Chrome keeps them and the other keys when it exits", async () => {
    const box = sandbox();
    onTestFinished(async () => {
      await stopSandboxProcesses(box.home);
      box.cleanup();
    });
    addIdentity("prefs", box.env);
    const prefsFile = join(identityDir("prefs", box.env), "Default", "Preferences");
    mkdirSync(join(identityDir("prefs", box.env), "Default"), { recursive: true });
    writeFileSync(prefsFile, JSON.stringify({ homepage: "https://example.test/kept" }));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--identity", "prefs", "--headless"],
      env: box.env as Record<string, string>,
      cwd: box.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "prefs", version: "0.0.0" });
    await client.connect(transport);
    await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
    await client.close();
    // Chrome writes the whole file again as it exits.
    expect(await waitFor(() => sandboxProcesses(box.home).length === 0, 10_000)).toBe(true);
    expect(read(prefsFile)).toMatchObject({ homepage: "https://example.test/kept", ...QUIET });
  }, 60_000);
});
