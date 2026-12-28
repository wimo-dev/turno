import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { expect, it, onTestFinished } from "vitest";
import { writeFlow } from "../src/flows.js";
import { addIdentity } from "../src/identities.js";
import { chromeUnavailable } from "./helpers/chrome.js";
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
