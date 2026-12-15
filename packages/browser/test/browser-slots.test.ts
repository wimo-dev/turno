import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserSlot, hostSettingsFile, writeHostSettings } from "../src/browser-slots.js";
import { RuntimeReport } from "../src/runtime-stats.js";

const machine = vi.hoisted(() => ({ load: 0.5 }));
vi.mock("node:os", async (actual) => ({
  ...(await actual<typeof import("node:os")>()),
  loadavg: () => [machine.load, 0, 0],
}));

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function env(max?: string): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), "turno-slots-"));
  homes.push(home);
  // Every root turno reads, so no child writes outside it (on Windows HOME alone does not move them).
  const roots = {
    TURNO_STATE_DIR: join(home, "state"),
    TURNO_DATA_DIR: join(home, "data"),
    TURNO_CONFIG_DIR: join(home, "config"),
  };
  return { HOME: home, ...roots, ...(max ? { TURNO_BROWSER_MAX_BROWSERS: max } : {}) };
}

const cli = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const cliIn =
  (e: NodeJS.ProcessEnv) =>
  (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { env: e, encoding: "utf8" });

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

  it("takes the cap host set kept, in a process started after it, below TURNO_BROWSER_MAX_BROWSERS", async () => {
    const e = env();
    const tb = cliIn(e);
    expect(tb("host", "set", "--max-browsers", "0").stderr).toContain(
      'takes a whole number, 1 or more, or none, not "0"',
    );
    expect(tb("host", "set", "--max-browsers", "1").status).toBe(0);
    const shown = JSON.parse(tb("host", "--json").stdout);
    expect([shown.maxBrowsers, shown.from, shown.running]).toEqual([1, "host set --max-browsers", 0]);
    const said: string[] = [];
    const a = await browserSlot("alpha", e, () => {});
    const b = browserSlot("beta", e, (m, first) => first && said.push(m));
    await new Promise((r) => setTimeout(r, 300));
    expect(said).toEqual(["1 of 1 browsers run (host set --max-browsers): alpha; this launch waits for one to close"]);
    expect(JSON.parse(tb("host", "--json").stdout).waiting).toBe(1);
    a();
    (await b)();
    // The variable wins over it.
    const over = spawnSync(process.execPath, [cli, "host", "--json"], {
      env: { ...e, TURNO_BROWSER_MAX_BROWSERS: "3" },
      encoding: "utf8",
    });
    expect(JSON.parse(over.stdout)).toMatchObject({ maxBrowsers: 3, from: "TURNO_BROWSER_MAX_BROWSERS" });
    expect(said).toHaveLength(1);
    expect(tb("host", "set", "--max-load", "0").stderr).toContain('--max-load takes a number over 0, or none, not "0"');
    // JSON has no Infinity: it would be written as null, and the file would no longer hold the settings.
    for (const big of ["Infinity", "1e309"])
      expect([tb("host", "set", "--max-load", big).status, existsSync(hostSettingsFile(e))]).toEqual([2, true]);
    expect(tb("host", "--json").status).toBe(0);
    expect(tb("host", "set", "--max-load", "2.5").status).toBe(process.platform === "win32" ? 2 : 0);
    expect(JSON.parse(tb("host", "--json").stdout)).toMatchObject({
      maxBrowsers: 1,
      maxLoad: process.platform === "win32" ? null : 2.5,
    });
    expect(tb("host", "set", "--max-load", "none").status).toBe(0);
    expect(tb("host", "set", "--max-browsers", "none").status).toBe(0);
    expect(tb("host").stdout).toContain("max browsers: no limit");
  });

  it("host leaves attach mode's browser out of the count, and names the ones started before the limit", async () => {
    const e = env();
    const tb = cliIn(e);
    const launched = (engine: string) => ({
      engine,
      pid: null,
      launchedAt: new Date().toISOString(),
      launchMs: 1000,
      pages: { open: 1, parked: 0 },
      lastNavigationAt: null,
    });
    // alpha started with no cap; then the cap, a slot for gamma, and the person's Chrome for beta.
    const reports = ["alpha", "beta", "gamma"].map((id) => (tb("add", id), new RuntimeReport(id, e)));
    reports[0]!.set({}, launched("chrome"));
    expect(tb("host", "set", "--max-browsers", "2").status).toBe(0);
    const give = await browserSlot("gamma", e, () => {});
    reports[2]!.set({}, launched("chrome"));
    reports[1]!.set({}, launched("attach"));
    const shown = JSON.parse(tb("host", "--json").stdout);
    expect([shown.running, shown.attached, shown.beforeLimit]).toEqual([2, 1, 1]);
    expect(tb("host").stdout).toContain(
      "browsers running: 2, 1 started before the limit and holds no slot, 1 attached (your own Chrome, not counted)",
    );
    give();
    for (const r of reports) r.remove();
  });

  it("a launch already waiting takes a change host set makes to the cap", async () => {
    const e = env();
    writeHostSettings({ maxBrowsers: 1 }, e);
    const a = await browserSlot("alpha", e, () => {});
    const waits: string[] = [];
    const b = browserSlot("beta", e, (m) => waits.push(m));
    await new Promise((r) => setTimeout(r, 300));
    expect(waits.length).toBeGreaterThan(0);
    writeHostSettings({}, e);
    const later = new Promise((r) => setTimeout(() => r("still waiting"), 5_000));
    expect(await Promise.race([b.then((give) => (give(), "launched")), later])).toBe("launched");
    a();
  });

  it("a host.json that is not the settings is a one-line error, and host set replaces it, saying so", async () => {
    const e = env();
    const tb = cliIn(e);
    const file = hostSettingsFile(e);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{");
    const broken = tb("host");
    expect(broken.status).toBe(2);
    expect(broken.stderr).toContain(`${file} does not hold turno-browser's host settings: fix it, or replace it with`);
    expect(broken.stderr).not.toMatch(/\n\s+at /);
    await expect(browserSlot("alpha", e, () => {})).rejects.toThrow("does not hold turno-browser's host settings");
    const fixed = tb("host", "set", "--max-browsers", "2");
    expect([fixed.status, fixed.stderr]).toEqual([
      0,
      `replaced ${file}, which did not hold turno-browser's host settings\n`,
    ]);
    expect(JSON.parse(tb("host", "--json").stdout).maxBrowsers).toBe(2);
  });

  it("refuses a launch while the 1-minute load is over host set --max-load, and names how to drop it", async () => {
    const e = env("1");
    writeHostSettings({ maxLoad: 4 }, e);
    machine.load = 6.5;
    await expect(browserSlot("alpha", e, () => {})).rejects.toThrow(
      "BROWSER_LOAD: this machine's 1-minute load is 6.50, over the 4 that host set --max-load keeps, so the browser does not launch; try again when it is lower, or drop the limit with turno-browser host set --max-load none",
    );
    expect(existsSync(join(e.TURNO_STATE_DIR!, "browser", "slots"))).toBe(false);
    machine.load = 3.9;
    (await browserSlot("alpha", e, () => {}))();
    machine.load = 0.5;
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

  it("a process that exits while it waits leaves no ticket", async () => {
    const e = env("1");
    const a = await browserSlot("alpha", e, () => {});
    const built = pathToFileURL(fileURLToPath(new URL("../dist/browser-slots.js", import.meta.url))).href;
    const script = `import(${JSON.stringify(built)}).then((m) => m.browserSlot("beta", process.env, () => process.exit(0)))`;
    expect(spawnSync(process.execPath, ["-e", script], { env: { ...process.env, ...e } }).status).toBe(0);
    expect(readdirSync(join(e.TURNO_STATE_DIR!, "browser", "slots")).map((f) => f.slice(0, 5))).toEqual(["slot-"]);
    a();
  });

  it("frees the slot of a process that is gone or whose pid another process has, and does nothing without a cap", async () => {
    const e = env("1");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const dir = join(e.TURNO_STATE_DIR!, "browser", "slots");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `slot-1-${dead}-ab`), "2026-01-01T00:00:00.000Z\ngone");
    // pid 1 runs, but it started after this slot's process did: the pid is another process's now.
    if (process.platform !== "win32") writeFileSync(join(dir, "slot-2-1-cd"), "2000-01-01T00:00:00.000Z\nreused");
    const waited: string[] = [];
    (await browserSlot("next", e, (m) => waited.push(m)))();
    await browserSlot("free", env(), () => waited.push("no cap"));
    expect(waited).toEqual([]);
    await expect(browserSlot("x", { ...e, TURNO_BROWSER_MAX_BROWSERS: "0" }, () => {})).rejects.toThrow(
      'TURNO_BROWSER_MAX_BROWSERS must be a whole number, 1 or more, not "0"',
    );
  });
});
