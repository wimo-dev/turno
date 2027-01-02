import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentCode } from "../../dist/agent-code.js";
import { createHost } from "../../dist/host.js";
import { upstream } from "../../dist/upstream.js";
import { Recording } from "../../dist/recordings.js";
import { VaultGuard } from "../../dist/redact.js";

// Loaded only in the devtools tests' child process. Each point named in TURNO_TEST_HOLD_POINTS,
// the first time it is reached, writes <TURNO_TEST_HOLDS>/<point> and goes on once the test
// writes <point>.go next to it:
// - login-before-mark: browser_login's first check of the page, before it holds the page;
// - start-after-check: a devtools start past its checks, before the recording starts;
// - start-before-check: a devtools start before its checks;
// - start-returned: a successful start before the host marks it active;
// - stop-before-driver: a stop past its checks, before the driver runs.
const dir = process.env.TURNO_TEST_HOLDS;
const points = new Set((process.env.TURNO_TEST_HOLD_POINTS ?? "").split(",").filter(Boolean));

async function hold(point) {
  if (!dir || !points.delete(point)) return;
  writeFileSync(join(dir, point), "");
  while (!existsSync(join(dir, `${point}.go`))) await new Promise((r) => setTimeout(r, 20));
}

function before(proto, method, when) {
  const own = proto[method];
  proto[method] = async function (...args) {
    const point = when(args, new Error().stack ?? "");
    if (point) await hold(point);
    return await own.apply(this, args);
  };
}

before(AgentCode.prototype, "refusal", (args) => (args[1] === "browser_login" ? "login-before-mark" : undefined));
before(Recording.prototype, "yieldToDevtools", () => "start-after-check");
before(VaultGuard.prototype, "settled", (_args, stack) =>
  /refuseStartWhileHeld/.test(stack) ? "start-before-check" : undefined,
);

// Pause a successful start after the driver returns, before the host records it.
if (points.has("start-returned") || points.has("stop-before-driver")) {
  const config = await upstream().tools.resolveCLIConfigForMCP({ browser: "chrome" }, {});
  const host = createHost({ config, cliOptions: {}, turnoTools: [] });
  const backend = await host.factory.create({ cwd: dir, clientName: "hold" });
  before(Object.getPrototypeOf(backend), "beforeStock", (args) =>
    args[2] === "browser_stop_tracing" ? "stop-before-driver" : undefined,
  );
  before(Object.getPrototypeOf(backend), "afterStock", (args) =>
    /^browser_start_(tracing|video|recording)$/.test(args[2]) && !args[5].isError ? "start-returned" : undefined,
  );
}

if (points.has("failed-trace-stop") || points.has("failed-dispose")) {
  const proto = upstream().tools.BrowserBackend.prototype;
  const { callTool, dispose } = proto;
  proto.callTool = async function (name, ...args) {
    if (name === "browser_stop_tracing" && points.delete("failed-trace-stop")) {
      this._context._tracing = undefined;
      return { isError: true, content: [] };
    }
    return callTool.call(this, name, ...args);
  };
  proto.dispose = async function () {
    await dispose.call(this);
    if (points.delete("failed-dispose")) throw new Error("Session disposal failed");
  };
}
