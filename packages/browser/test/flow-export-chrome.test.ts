import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { requireSecretStore } from "turno-core/secrets";
import { expect, it, onTestFinished } from "vitest";
import { writeFlow } from "../src/flows.js";
import { addIdentity } from "../src/identities.js";
import { vaultAdd } from "../src/vault.js";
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
    writeFlow(
      "work",
      {
        name: "signed-in",
        identity: "work",
        version: 2,
        created: "",
        updated: "",
        params: [{ name: "pin", sensitive: true }],
        steps: [
          { tool: "browser_navigate", args: { url } },
          {
            tool: "browser_type",
            args: { text: { $param: "pin" } },
            url,
            targets: { target: { locators: [{ kind: "css", selector: "#pin" }] } },
          },
          { tool: "browser_login", args: { site: "mail" } },
          {
            tool: "browser_click",
            args: {},
            signInSubmit: true,
            targets: { target: { locators: [{ kind: "css", selector: "button" }] } },
          },
          { tool: "browser_wait_for", args: { text: "Signed in" } },
        ],
      },
      env,
    );

    mkdirSync(join(sb.home, "node_modules", "@playwright"), { recursive: true });
    symlinkSync(pkg, join(sb.home, "node_modules", "turno-browser"), "junction");
    symlinkSync(
      dirname(require.resolve("@playwright/test/package.json")),
      join(sb.home, "node_modules", "@playwright", "test"),
      "junction",
    );
    const file = join(sb.home, "signed-in.spec.ts");
    await run(process.execPath, [join(pkg, "dist/cli/main.js"), "flows", "work", "signed-in", "--playwright", file], {
      env,
      timeout: 10_000,
    });
    const source = readFileSync(file, "utf8");
    expect([username, password, pin].some((value) => source.includes(value))).toBe(false);
    expect(source).not.toContain("TODO");
    const config = sb.write(
      "playwright.config.cjs",
      `module.exports = {
  testDir: ".",
  workers: 1,
  use: { browserName: "chromium", launchOptions: { executablePath: ${JSON.stringify(chromeExecutable())} } },
};`,
    );
    const { stdout } = await run(
      process.execPath,
      [require.resolve("@playwright/test/cli"), "test", "--config", config, "--reporter", "line"],
      { cwd: sb.home, env, timeout: 60_000 },
    );
    expect(stdout).toContain("1 passed");
    expect(signedIn).toBe(1);
    console.log("1 exported test passed, 1 form accepted, 3 fixture values absent from the test file");
  },
  90_000,
);
