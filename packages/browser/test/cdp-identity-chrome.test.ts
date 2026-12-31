import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { identityDir, identityStateDir } from "../src/ids.js";
import { addIdentity } from "../src/identities.js";
import { readRuntimeLock } from "../src/runtime-lock.js";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeExecutable, stopSandboxProcesses } from "./helpers/chrome.js";
import { sandbox } from "./helpers/sandbox.js";

const reason = process.env.TURNO_SKIP_CHROME === "1" || !chromeExecutable();
const cli = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const SAMPLES = 12;
// The most the median pin wait may be, per CI runner label, from the medians this test logs there
// (#1071), each job log of every attempt one sample: the devbox, 52, median 16.3 ms and max 44.3;
// ubuntu-latest, 29, median 49.1 and max 96.8; macos-15-intel, 40, median 69.6 and max 230.5. The
// devbox keeps 50. A hosted budget is that max times 1.6, rounded up to 10 ms: one macOS job ran about
// 1.55 times slower than another across every step (#665). Each stays far below the 2 s a pin may wait
// before it counts as late. Other runners (Windows, turno-macos-air, a laptop) only log the median.
const PIN_MEDIAN_BUDGET_MS: Record<string, number> = {
  "turno-linux-self-hosted": 50,
  "ubuntu-latest": 160,
  "macos-15-intel": 370,
};
const runner = process.env.CI_LINUX_RUNNER ?? process.env.CI_MACOS_RUNNER;
const pinBudget = runner === undefined ? undefined : PIN_MEDIAN_BUDGET_MS[runner];

const PROGRAM = String.raw`
import { readFileSync } from "node:fs";
async function run() {
  if (process.platform === "linux") {
    const { chromePid } = JSON.parse(readFileSync(process.argv[3], "utf8"));
    if (!Number.isSafeInteger(chromePid) || chromePid < 1) throw Error("Chrome pid");
    const flags = readFileSync("/proc/" + chromePid + "/cmdline", "utf8").split("\0");
    if (flags.includes("--no-sandbox") || flags.some(f => f.startsWith("--remote-debugging-port")))
      throw Error("Chrome launch flags");
    if (!flags.includes("--remote-debugging-pipe")) throw Error("Chrome pipe");
  }
  const link = process.env.TURNO_CDP_URL;
  const version = await fetch(process.env.TURNO_CDP_HTTP + "/json/version").then(r => r.json());
  if (version.webSocketDebuggerUrl !== link) throw Error("discovery");
  const socket = new WebSocket(link);
  const requests = new Map();
  let id = 0;
  socket.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (requests.has(msg.id)) {
      requests.get(msg.id)(msg);
      requests.delete(msg.id);
    }
  };
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(Error("connect"));
  });
  const call = (method, params, sessionId) => new Promise(resolve => {
    requests.set(++id, resolve);
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  for (const m of ["Extensions.loadUnpacked", "Extensions.uninstall"]) {
    const reply = await call(m, {});
    if (!reply.error?.message.includes("not allowed")) throw Error("extension gate");
  }
  for (let i = 0; i < Number(process.argv[2]); i++) {
    const created = await call("Target.createTarget", { url: "about:blank" });
    const targetId = created.result.targetId;
    const { result: { sessionId } } = await call("Target.attachToTarget", { targetId, flatten: true });
    const nav = await call("Page.navigate", { url: process.argv[1] + "/" + i }, sessionId);
    if (nav.error || nav.result.errorText) throw Error("navigation");
    await call("Target.closeTarget", { targetId });
  }
  socket.close();
}
run().catch(e => { console.error(e.message.split("\n")[0]); process.exit(1); });
`;

describe.skipIf(reason)("the identity CDP endpoint", () => {
  it("bounds the pin wait and preserves the pinned first request on a sandboxed Chrome", async () => {
    const sb = sandbox();
    const headers: string[] = [];
    const server = createServer((req, res) => {
      if (/^\/\d+$/.test(req.url ?? "")) headers.push(req.headers["user-agent"] ?? "");
      res.writeHead(200, { "content-type": "text/html" }).end("<title>Local fixture</title>");
    });
    try {
      addIdentity("work", sb.env);
      writeIdentitySettings("work", { userAgent: "coherent" }, sb.env);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const fixture = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const child = spawn(
        process.execPath,
        [
          cli,
          "cdp",
          "work",
          "--headless",
          "--yes",
          "--json",
          "--",
          process.execPath,
          "--input-type=module",
          "-e",
          PROGRAM,
          fixture,
          String(SAMPLES),
          join(identityStateDir("work", sb.env), "endpoint.json"),
        ],
        {
          cwd: sb.home,
          env: { ...sb.env, TURNO_BROWSER_EXPERIMENTAL_CDP: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      let error = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        error += chunk.toString();
      });
      const timer = setTimeout(() => child.kill(), 35_000);
      const code = await new Promise<number | null>((resolve) => child.once("exit", resolve)).finally(() =>
        clearTimeout(timer),
      );
      expect(code, error).toBe(0);
      expect(output.includes("/devtools/browser/") || error.includes("/devtools/browser/")).toBe(false);
      const reports = output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(reports[0]).toMatchObject({ identity: "work", port: expect.any(Number) });
      expect(reports[1]).toMatchObject({ closed: true, pinSamples: SAMPLES, pin_late: 0 });
      expect(headers.length).toBe(SAMPLES);
      expect(new Set(headers).size).toBe(1);
      expect(headers[0]).not.toContain("HeadlessChrome");
      expect(existsSync(join(identityDir("work", sb.env), "DevToolsActivePort"))).toBe(false);
      expect(readRuntimeLock("work", sb.env)).toBeUndefined();
      // Logged before the budget check, so a miss still leaves its number in the log.
      console.log(
        `CDP pin waits: ${SAMPLES} samples, median ${Number(reports[1].pinMedianMs).toFixed(2)} ms, ${reports[1].pin_late} late. First requests: ${headers.length} pinned. Chrome sandbox on.`,
      );
      if (pinBudget !== undefined) expect(reports[1].pinMedianMs).toBeLessThanOrEqual(pinBudget);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await stopSandboxProcesses(sb.home);
      sb.cleanup();
    }
  }, 50_000);
});
