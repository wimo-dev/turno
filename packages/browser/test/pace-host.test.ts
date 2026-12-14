import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Engine } from "../src/engine.js";
import { createHost } from "../src/host.js";
import { identityStateDir } from "../src/ids.js";
import { writeIdentitySettings } from "../src/settings.js";
import { upstream } from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  writeIdentitySettings("site", { pace: { budgets: [{ match: "example.com", limit: 6, window: "1m" }] } }, sb.env);
});
afterEach(() => sb.cleanup());

const noBrowser: Engine = { id: "chrome", launch: async () => Promise.reject(new Error("no browser in this test")) };

async function host(engineFlags = {}) {
  const config = await upstream().tools.resolveCLIConfigForMCP({ browser: "chrome", headless: true }, {});
  return createHost({ config, cliOptions: {}, engine: noBrowser, engineFlags, identity: { id: "site", env: sb.env } });
}

describe("the pace in the host", () => {
  it("reads the identity's pace as it starts, and says while it holds nothing", async () => {
    expect((await host()).holding?.()).toBe(false);
  });

  it("refuses read mode picked by a flag, and a pace.json it cannot read", async () => {
    await expect(host({ engine: "lightpanda" })).rejects.toThrow(/does not go with the identity's pace/);
    mkdirSync(identityStateDir("site", sb.env), { recursive: true });
    writeFileSync(join(identityStateDir("site", sb.env), "pace.json"), "{");
    await expect(host()).rejects.toThrow(/pace\.json cannot be read/);
    // With no pace, the gate (there for a cool-down) reads no pace.json and lets read mode be.
    writeIdentitySettings("site", { pace: null }, sb.env);
    expect([(await host()).holding?.(), (await host({ engine: "lightpanda" })).holding?.()]).toEqual([false, false]);
  });
});
