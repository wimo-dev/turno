import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { requireSecretStore } from "turno-core/secrets";
import { expect, it, onTestFinished } from "vitest";
import { launchChrome } from "../src/chrome-launch.js";
import { type FlowStep, writeFlow } from "../src/flows.js";
import { addIdentity, identityDir } from "../src/identities.js";
import { chromeEnv } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeExecutable, chromeUnavailable } from "./helpers/chrome.js";
import { flowSecretEnv } from "./helpers/flow-secret-store.js";
import { sandbox } from "./helpers/sandbox.js";

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const pkg = fileURLToPath(new URL("..", import.meta.url));
const unavailable = process.platform === "win32" || chromeUnavailable();

it.skipIf(unavailable)(
  "runs the exported Playwright test with vault references",
  async () => {
    const sb = sandbox();
    onTestFinished(() => sb.cleanup());
    const username = "export-test-account";
    const password = "export-test-password";
    const pin = "export-test-pin";
    let signedIn = 0;
    const server = createServer(async (req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.method === "POST" && req.url === "/session") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        if (form.get("username") === username && form.get("password") === password && form.get("pin") === pin)
          signedIn++;
        res.end(signedIn ? "<h1>Signed in</h1>" : "<h1>Sign-in failed</h1>");
      } else {
        res.end(`<form method="post" action="/session">
        <input name="username" autocomplete="username">
        <input id="pin" name="pin">
        <input name="password" type="password">
        <button>Sign in</button>
      </form>`);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/login`;

    const env = {
      ...flowSecretEnv(sb),
      TURNO_BROWSER_FLOW_EXPORT: "on",
      TURNO_BROWSER_FLOW_PARAMS: JSON.stringify({ pin: "keychain:fixture-pin" }),
    };
    addIdentity("work", env);
    await vaultAdd("work", "mail", { urls: [url], username, password }, { env });
    await requireSecretStore(env).set("fixture-pin", pin);
    const cookie = "fixture-cookie-value";
    const storage = "fixture-storage-value";
    const ctx = await launchChrome(
      identityDir("work", env),
      { id: "work", env },
      { channel: "chrome", headless: true, env: chromeEnv(env) },
    );
    try {
      await ctx.addCookies([
        { name: "session", value: cookie, url, httpOnly: true, expires: Date.now() / 1_000 + 3_600 },
      ]);
      const page = await ctx.newPage();
      await page.goto(url);
      await page.evaluate((value) => localStorage.setItem("session_token", value), storage);
    } finally {
      await ctx.close();
    }
    const steps: FlowStep[] = [
      { tool: "browser_navigate", args: { url } },
      {
        tool: "browser_type",
        args: { text: { $param: "pin" } },
        url,
        targets: { target: { locators: [{ kind: "css", selector: "#pin" }] } },
      },
      { tool: "browser_login", args: { site: "mail" } },
    ];
    const save = (name: string, steps: FlowStep[]) =>
      writeFlow(
        "work",
        {
          name,
          identity: "work",
          version: 2,
          created: "",
          updated: "",
          params: [{ name: "pin", sensitive: true }],
          steps,
        },
        env,
      );
    save("signed-in", [
      ...steps,
      {
        tool: "browser_click",
        args: {},
        signInSubmit: true,
        targets: { target: { locators: [{ kind: "css", selector: "button" }] } },
      },
      { tool: "browser_wait_for", args: { text: "Signed in" } },
    ]);
    save("inspect", [
      ...steps,
      { tool: "browser_wait_for", args: { text: cookie } },
      { tool: "browser_wait_for", args: { text: storage } },
      { tool: "browser_tabs", args: { action: "new" } },
    ]);
    save("vault-only", [steps[0]!, steps[2]!]);

    mkdirSync(join(sb.home, "node_modules", "@playwright"), { recursive: true });
    symlinkSync(pkg, join(sb.home, "node_modules", "turno-browser"), "junction");
    symlinkSync(
      dirname(require.resolve("@playwright/test/package.json")),
      join(sb.home, "node_modules", "@playwright", "test"),
      "junction",
    );
    const exportFlow = async (name: string) => {
      const file = join(sb.home, `${name}.spec.ts`);
      await run(process.execPath, [join(pkg, "dist/cli/main.js"), "flows", "work", name, "--playwright", file], {
        env,
        timeout: 20_000,
      });
      return readFileSync(file, "utf8");
    };
    const values = [username, password, pin, cookie, storage];
    const hits = (content: string) => values.filter((value) => content.includes(value)).length;
    const source = await exportFlow("signed-in");
    expect(hits(source)).toBe(0);
    expect(source).not.toContain("TODO");
    const failingSource = await exportFlow("inspect");
    expect(hits(await exportFlow("vault-only"))).toBe(0);
    expect({ cookie: failingSource.includes(cookie), storage: failingSource.includes(storage) }).toEqual({
      cookie: false,
      storage: false,
    });
    expect(hits(failingSource)).toBe(0);
    for (const step of [4, 5]) expect(failingSource).toContain(`TODO Step ${step} (browser_wait_for)`);
    const config = sb.write(
      "playwright.config.cjs",
      `module.exports = {
  testDir: ".",
  workers: 1,
  use: { browserName: "chromium", launchOptions: { executablePath: ${JSON.stringify(chromeExecutable())} } },
};`,
    );
    const playwright = async (name: string, debug?: string) => {
      const options = { cwd: sb.home, env: { ...env, DEBUG: debug }, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 };
      const args = [
        require.resolve("@playwright/test/cli"),
        "test",
        "--config",
        config,
        "--reporter",
        "line",
        `${name}.spec.ts`,
      ];
      return await run(process.execPath, args, options).then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
        (error: { code: number; stdout: string; stderr: string }) => {
          if (error.code !== 1 || !error.stdout) throw error;
          return { code: error.code, stdout: error.stdout, stderr: error.stderr };
        },
      );
    };
    const passing = await playwright("signed-in");
    expect(passing.stdout).toContain("1 passed");
    expect(passing.code).toBe(0);
    expect(signedIn).toBe(1);
    expect(hits(passing.stdout + passing.stderr)).toBe(0);
    vaultSetSubmit("work", "confirm", { env });
    const failing = await playwright("inspect");
    expect(failing.code).toBe(1);
    expect(failing.stdout).toContain("TODO Step 4");
    expect(hits(failing.stdout + failing.stderr)).toBe(0);
    const output = join(sb.home, "test-results");
    const files = readdirSync(output, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(files.some((entry) => entry.name === "error-context.md")).toBe(true);
    expect(
      files.reduce((count, entry) => count + hits(readFileSync(join(entry.parentPath, entry.name), "utf8")), 0),
    ).toBe(0);
    for (const [debug, name] of [
      ["pw:*", "signed-in"],
      ["pw:protocol", "vault-only"],
    ] as const) {
      const refused = await playwright(name, debug);
      expect(refused.code).toBe(1);
      expect(refused.stdout).toContain("Run without DEBUG");
      expect(hits(refused.stdout + refused.stderr)).toBe(0);
    }
    expect(signedIn).toBe(1);
    console.log("Cookie and storage text became 2 TODOs, 0 stored values in the export.");
    console.log("Both Playwright debug modes stopped before filling, with 0 fixture values in their output.");
    console.log("1 form accepted, 1 intentional failure, 0 fixture values in test results.");
  },
  90_000,
);
