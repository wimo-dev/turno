import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEngine } from "../src/engine.js";
import { identityStateDir } from "../src/ids.js";
import { addIdentity } from "../src/identities.js";
import { writeIdentitySettings } from "../src/settings.js";
import { readLaunchRecord, writeLaunchRecord } from "../src/shapes.js";
import { type McpConfig, upstream } from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * An engine refuses an exit rotation or a shape it cannot run at launch, before anything starts:
 * no browser runs here, the refusal comes first. And the launch record is best effort unless a
 * caller asks for the write error.
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  sb.write(".local/share/turno/browser/shapes/bench.json", JSON.stringify({ name: "bench" }));
});
afterEach(() => sb.cleanup());

async function config(): Promise<McpConfig> {
  return await upstream().tools.resolveCLIConfigForMCP({ browser: "chrome", userDataDir: `${sb.home}/profile` }, {});
}

async function launch(engine: "webkit" | "camoufox", settings: Parameters<typeof writeIdentitySettings>[1]) {
  addIdentity("work", sb.env);
  writeIdentitySettings("work", settings, sb.env);
  const cfg = await config();
  return createEngine(cfg, { engine }).launch({
    config: cfg,
    clientInfo: { cwd: sb.home, clientName: "test" },
    cliOptions: {},
    title: "test",
    identity: { id: "work", env: sb.env },
  });
}

describe("a launch refuses what its engine cannot run", () => {
  it("webkit refuses an exit rotation, naming the engine", async () => {
    await expect(launch("webkit", { egress: { rotation: "single", rows: ["office"] } })).rejects.toThrow(
      /engine "webkit"[\s\S]*go out directly/,
    );
  });
  it("webkit refuses a shape, naming the engine", async () => {
    await expect(launch("webkit", { shape: { profile: "bench.json" } })).rejects.toThrow(
      /shape does not go with engine "webkit"/,
    );
  });
  it("camoufox refuses a shape, naming the engine", async () => {
    await expect(launch("camoufox", { shape: { profile: "bench.json" } })).rejects.toThrow(
      /shape does not go with engine "camoufox"/,
    );
  });
});

describe("the launch record", () => {
  const record = { at: new Date(0).toISOString(), engine: "chrome", exit: "office" };

  it("swallows a write error by default and throws it when asked to be loud", () => {
    // A file where the identity's state folder should be: the record cannot be written.
    const state = identityStateDir("work", sb.env);
    sb.write(state.slice(sb.home.length + 1), "not a folder");
    expect(() => writeLaunchRecord("work", record, sb.env)).not.toThrow();
    expect(readLaunchRecord("work", sb.env)).toBeUndefined();
    // The file system's own error, not one of ours: its code says why the write failed.
    expect(() => writeLaunchRecord("work", record, sb.env, true)).toThrow(
      expect.objectContaining({ code: expect.any(String) }),
    );
  });

  it("writes the same record either way when the folder is writable", () => {
    writeLaunchRecord("work", record, sb.env, true);
    expect(readLaunchRecord("work", sb.env)?.exit).toBe("office");
    writeLaunchRecord("work", { ...record, exit: "peer" }, sb.env);
    expect(readLaunchRecord("work", sb.env)?.exit).toBe("peer");
  });
});
