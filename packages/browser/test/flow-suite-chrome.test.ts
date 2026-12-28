import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { writeFlow } from "../src/flows.js";
import { addIdentity } from "../src/identities.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { sandbox } from "./helpers/sandbox.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

it.skipIf(chromeUnavailable())(
  "selects changed flows and classifies a real retry",
  async () => {
    const sb = sandbox();
    onTestFinished(() => sb.cleanup());
    const visits = { stable: 0, retry: 0 };
    const server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url === "/stable") {
        visits.stable++;
        res.end("<h1>Ready</h1>");
      } else if (req.url === "/retry") {
        visits.retry++;
        res.end(visits.retry % 2 ? "<h1>Loading</h1>" : "<h1>Ready</h1>");
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    addIdentity("work", sb.env);
    const save = (name: string, description: string) =>
      writeFlow(
        "work",
        {
          name,
          identity: "work",
          version: 1,
          description,
          created: "",
          updated: "",
          params: [],
          steps: [
            { tool: "browser_navigate", args: { url: `${base}/${name}` } },
            { tool: "browser_wait_for", args: { text: "Ready", time: 0.25 } },
          ],
        },
        sb.env,
      );
    save("stable", "Always ready");
    save("retry", "Alternates");
    const suite = async (...args: string[]) => {
      const cmd = [cli, "flows", "run", "--identity", "work", "--headless", "--json", ...args];
      const result = await exec(process.execPath, cmd, { env: sb.env, timeout: 50_000 }).then(
        ({ stdout }) => ({ code: 0, stdout }),
        (error: { code: number; stdout: string }) => {
          if (error.code !== 1 || !error.stdout) throw error;
          return { code: error.code, stdout: error.stdout };
        },
      );
      return { code: result.code, ...JSON.parse(result.stdout) };
    };

    expect(await suite("--only-changed")).toMatchObject({
      code: 1,
      passed: 1,
      failed: 1,
      flaky: 0,
      skipped: 0,
      flows: [
        { name: "retry", attempts: 1 },
        { name: "stable", attempts: 1 },
      ],
    });
    expect(visits).toEqual({ stable: 1, retry: 1 });

    visits.retry = 0;
    save("retry", "Changed to select it");
    expect(await suite("--only-changed", "--detect-flaky")).toMatchObject({
      code: 1,
      passed: 0,
      failed: 0,
      flaky: 1,
      skipped: 1,
      flows: [
        { name: "retry", status: "flaky", attempts: 2 },
        { name: "stable", status: "skipped", attempts: 0 },
      ],
    });
    expect(visits).toEqual({ stable: 1, retry: 2 });

    expect(await suite("--only-changed", "--allow-flaky")).toMatchObject({ code: 0, skipped: 2 });
    expect(visits).toEqual({ stable: 1, retry: 2 });
    console.log(
      "Baseline 2 attempts, 1 failed. Changed run 2 attempts for 1 flaky flow, 1 skipped. Allowed run 0 attempts, exit 0.",
    );
  },
  90_000,
);
