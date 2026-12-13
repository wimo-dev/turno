import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { browserSlot } from "../src/browser-slots.js";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function env(max?: string): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), "turno-slots-"));
  homes.push(home);
  return { HOME: home, TURNO_STATE_DIR: join(home, "state"), ...(max ? { TURNO_BROWSER_MAX_BROWSERS: max } : {}) };
}

describe("browserSlot", () => {
  it("over the cap, waits first come first served and says for what; a release lets the next one in", async () => {
    const e = env("1");
    const said: string[] = [];
    const a = await browserSlot("alpha", e, () => said.push("a waited"));
    const order: string[] = [];
    const b = browserSlot("beta", e, (m, first) => first && said.push(m)).then((r) => (order.push("beta"), r));
    await new Promise((r) => setTimeout(r, 30));
    const c = browserSlot("gamma", e, (m, first) => first && said.push(m)).then((r) => (order.push("gamma"), r));
    await new Promise((r) => setTimeout(r, 300));
    expect(order).toEqual([]);
    expect(said).toEqual([
      "1 of 1 browsers run (TURNO_BROWSER_MAX_BROWSERS): alpha; this launch waits for one to close",
      "1 of 1 browsers run (TURNO_BROWSER_MAX_BROWSERS): alpha; this launch waits for one to close, 1 ahead of it",
    ]);
    a();
    (await b)();
    (await c)();
    expect(order).toEqual(["beta", "gamma"]);
    expect(readdirSync(join(e.TURNO_STATE_DIR!, "browser", "slots"))).toEqual([]);
  });

  it("a server that closes while it waits gives up its place", async () => {
    const e = env("1");
    const a = await browserSlot("alpha", e, () => {});
    const closing = new AbortController();
    const waiting = browserSlot("beta", e, () => closing.abort(), closing.signal);
    await expect(waiting).rejects.toThrow("the server closed while its browser waited for a slot");
    expect(readdirSync(join(e.TURNO_STATE_DIR!, "browser", "slots")).map((f) => f.slice(0, 5))).toEqual(["slot-"]);
    a();
  });

  it("frees the slot of a process that is gone, and does nothing without a cap", async () => {
    const e = env("1");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const dir = join(e.TURNO_STATE_DIR!, "browser", "slots");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `slot-1-${dead}-ab`), "gone");
    const waited: string[] = [];
    (await browserSlot("next", e, (m) => waited.push(m)))();
    await browserSlot("free", env(), () => waited.push("no cap"));
    expect(waited).toEqual([]);
    await expect(browserSlot("x", { ...e, TURNO_BROWSER_MAX_BROWSERS: "0" }, () => {})).rejects.toThrow(
      'TURNO_BROWSER_MAX_BROWSERS must be a whole number, 1 or more, not "0"',
    );
  });
});
