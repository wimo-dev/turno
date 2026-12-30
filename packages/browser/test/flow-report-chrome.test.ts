import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { expect, it, onTestFinished } from "vitest";
import { writeFlow } from "../src/flows.js";
import { addIdentity } from "../src/identities.js";
import { totp } from "../src/totp.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { sandbox } from "./helpers/sandbox.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

it.skipIf(chromeUnavailable())(
  "reports a passing and a failing expectation in JUnit",
  async () => {
    const sb = sandbox();
    onTestFinished(() => sb.cleanup());
    const fixtureValue = "report-fixture-page-value";
    const server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(`<title>${fixtureValue}</title><h1>${req.url === "/ready" ? "Ready" : fixtureValue}</h1>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    addIdentity("work", sb.env);
    for (const name of ["ready", "missing"])
      writeFlow(
        "work",
        {
          name,
          identity: "work",
          version: 4,
          created: "",
          updated: "",
          params: [{ name: "outcome", sensitive: false, expected: "Ready" }],
          steps: [
            { tool: "browser_navigate", args: { url: `${base}/${name}` } },
            { tool: "browser_wait_for", args: { text: { $param: "outcome" }, time: 0.25 } },
          ],
        },
        sb.env,
      );

    const args = [cli, "flows", "work", "ready", "missing", "--headless", "--report", "junit"];
    const { code, stdout, stderr } = await exec(process.execPath, args, { env: sb.env, timeout: 50_000 }).then(
      (result) => ({ code: 0, ...result }),
      (error: { code: number; stdout: string; stderr: string }) => {
        if (error.code !== 1 || !error.stdout) throw error;
        return error;
      },
    );
    expect(code).toBe(1);
    expect((stdout + stderr).includes(fixtureValue)).toBe(false);
    expect(XMLValidator.validate(stdout)).toBe(true);
    const parsed = new XMLParser({ ignoreAttributes: false, parseAttributeValue: true }).parse(stdout);
    const suite = parsed.testsuites.testsuite;
    expect(suite).toMatchObject({
      "@_tests": 2,
      "@_failures": 1,
      testcase: [
        { "@_name": "ready", "@_time": expect.any(Number) },
        { "@_name": "missing", "@_time": expect.any(Number), failure: { "@_message": "Step 2 of 2 failed." } },
      ],
    });
    expect(suite.testcase[0].failure).toBeUndefined();
    expect(suite.testcase.every((test: { "@_time": number }) => test["@_time"] > 0)).toBe(true);
    console.log("JUnit 2 testcases, 1 failure, 2 elapsed times, 0 fixture values, exit 1.");
  },
  60_000,
);

it.skipIf(chromeUnavailable())(
  "reports a failed expectation after vault sign-in and one-time code without including their values",
  async () => {
    const sb = sandbox();
    onTestFinished(async () => {
      await stopSandboxProcesses(sb.home);
      sb.cleanup();
    });
    fakeSecretStore(sb);
    const username = "report-fixture@example.com";
    const password = "report-fixture-password";
    const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
    const params = { secret, algorithm: "SHA1" as const, digits: 6, period: 30 };
    let signIns = 0;
    const verified: string[] = [];
    const server = createServer((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (req.method === "GET" && req.url === "/login") {
        res.end(`<title>Sign in</title><form method="post" action="/password">
          <label>Email <input name="email" type="email" autocomplete="username"></label>
          <label>Password <input name="password" type="password" autocomplete="current-password"></label>
          <button>Sign in</button></form>`);
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (part: string) => {
        body += part;
      });
      req.on("end", () => {
        const fields = new URLSearchParams(body);
        if (req.url === "/password" && fields.get("email") === username && fields.get("password") === password) {
          signIns++;
          res.end(`<title>Two-step</title><h1>Verify your code</h1><form method="post" action="/verify">
            <label>Code <input name="otp" autocomplete="one-time-code" inputmode="numeric"></label>
            <button>Verify</button></form>`);
          return;
        }
        const code = fields.get("otp");
        const now = Date.now();
        if (req.url === "/verify" && code && [now, now - 30_000].some((at) => totp(params, at) === code)) {
          verified.push(code);
          res.end(`<title>Signed in</title><h1>Signed in</h1><p>${username} ${password} ${code}</p>`);
          return;
        }
        res.writeHead(403).end("Not accepted");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/login`;
    addIdentity("work", sb.env);
    await vaultAdd("work", "local", { urls: [url], username, password, totp: secret }, { env: sb.env });
    vaultSetSubmit("work", "auto", { env: sb.env });
    writeFlow(
      "work",
      {
        name: "sign-in",
        identity: "work",
        version: 4,
        created: "",
        updated: "",
        params: [{ name: "outcome", sensitive: false, expected: "Missing dashboard" }],
        steps: [
          { tool: "browser_navigate", args: { url } },
          { tool: "browser_login", args: { site: "local" } },
          { tool: "browser_wait_for", args: { text: "Verify your code", time: 3 } },
          { tool: "browser_login", args: { site: "local" } },
          { tool: "browser_wait_for", args: { text: { $param: "outcome" }, time: 0.25 } },
        ],
      },
      sb.env,
    );

    for (const format of ["json", "junit"]) {
      const args = [cli, "flows", "work", "sign-in", "--headless", "--report", format];
      const { code, stdout, stderr } = await exec(process.execPath, args, { env: sb.env, timeout: 45_000 }).then(
        (result) => ({ code: 0, ...result }),
        (error: { code: unknown; stdout: string; stderr: string }) => error,
      );
      expect(code).toBe(1);
      expect(signIns).toBe(format === "json" ? 1 : 2);
      expect(verified).toHaveLength(signIns);
      for (const value of [username, encodeURIComponent(username), password, secret, ...verified])
        expect((stdout + stderr).includes(value)).toBe(false);
      const message = "Step 5 of 5 failed.";
      if (format === "json") {
        expect(JSON.parse(stdout)).toMatchObject({ tests: 1, failures: 1, flows: [{ name: "sign-in", message }] });
      } else {
        expect(XMLValidator.validate(stdout)).toBe(true);
        const parsed = new XMLParser({ ignoreAttributes: false, parseAttributeValue: true }).parse(stdout);
        expect(parsed.testsuites.testsuite).toMatchObject({
          "@_tests": 1,
          "@_failures": 1,
          testcase: { "@_name": "sign-in", failure: { "@_message": message } },
        });
      }
    }
    console.log("JSON and JUnit: 2 accepted sign-ins, 2 verified codes, 2 reported failures, 0 fixture values.");
  },
  100_000,
);
