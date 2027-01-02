import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createEngine } from "../src/engine.js";
import { checkExit, exitPoint } from "../src/exit-geo.js";
import { identityStateDir } from "../src/ids.js";
import { upstream } from "../src/upstream.js";
import { geolocationLaunchRefusal, launchGeolocation } from "../src/geolocation.js";
import { addIdentity } from "../src/identities.js";
import { planSettings } from "../src/session-export.js";
import { writeIdentitySettings } from "../src/settings.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  addIdentity("work", sb.env);
});
afterEach(() => sb.cleanup());

const write =
  (geolocation: unknown, more = {}) =>
  () =>
    writeIdentitySettings("work", { geolocation, ...more } as never, sb.env);

it("identity.json geolocation is format 18, in range, only with the Chrome turno launches, and never exported", () => {
  expect(write({ latitude: 48.86, longitude: 2.35, accuracy: 50 })()).toMatchObject({ version: 18 });
  expect(write("exit")()).toMatchObject({ geolocation: "exit" });
  expect(write({ latitude: 91, longitude: 0 })).toThrow(/geolocation must be "exit" or/);
  expect(write({ latitude: 0, longitude: 0, accuracy: 0 })).toThrow(/accuracy must be 1 to 100000 meters/);
  expect(write("exit", { engine: "lightpanda" })).toThrow(/geolocation does not go with the lightpanda engine/);
  expect(planSettings({ geolocation: "exit" }, undefined).leftOut).toEqual([
    { key: "geolocation", why: expect.stringMatching(/only turno-browser set <id> --geolocation/) },
  ]);
});

it("exit denies the location to every site, over any grant, without a proxy or an exit point", async () => {
  const id = { id: "work", env: sb.env };
  const grant = { geolocation: { grant: ["https://maps.example"] } };
  expect(await launchGeolocation(id, "exit", undefined, grant)).toEqual({ permissions: { geolocation: "deny" } });
  const proxy = { server: "http://127.0.0.1:9" };
  const file = join(identityStateDir("work", sb.env), "exit-geo.json");
  const failing = () => Promise.reject(new Error("refused"));
  expect(await exitPoint(id, proxy, failing)).toEqual({
    error: `the exit lookup failed (refused), and ${file} holds no point for this proxy`,
  });
  const at = (latitude: number, longitude: number) => () =>
    Promise.resolve({ country: "MX", timezone: "America/Mexico_City", latitude, longitude });
  expect(await exitPoint(id, proxy, at(48.86, 2.35))).toEqual({ latitude: 48.86, longitude: 2.35 });
  // The point is kept: the next launch does not ask again.
  expect(await exitPoint(id, proxy, failing)).toEqual({ latitude: 48.86, longitude: 2.35 });
  // Another user name on the same gateway can exit elsewhere: asked again, and never kept in clear.
  const other = { ...proxy, username: "cust-country-de", password: "pw" };
  expect(await exitPoint(id, other, at(52.52, 13.4))).toEqual({ latitude: 52.52, longitude: 13.4 });
  expect(readFileSync(file, "utf8")).not.toMatch(/cust-country-de|pw/);
  // A damaged entry is no point: asked again, and denied when that fails.
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), latitude: "52.52" }));
  expect(await exitPoint(id, other, failing)).toHaveProperty("error", expect.stringContaining(file));
  // So is one checked in the future: it would never expire.
  writeFileSync(
    file,
    JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), latitude: 1, checkedAt: Date.now() + 9e9 }),
  );
  expect(await exitPoint(id, other, at(52.52, 13.4))).toEqual({ latitude: 52.52, longitude: 13.4 });
});

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "exit uses the new point without keeping it when the state folder is read-only",
  async () => {
    write("exit")();
    const dir = identityStateDir("work", sb.env);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500);
    try {
      const id = { id: "work", env: sb.env };
      const proxy = { server: gateway.server };
      expect(await exitPoint(id, proxy, counted("MX", presented.timezone))).toEqual({ latitude: 1.5, longitude: 2.5 });
      expect(existsSync(join(dir, "exit-geo.json"))).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
  },
);

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "the exit check reports mismatches and distance when the state folder is read-only",
  async () => {
    const dir = identityStateDir("work", sb.env);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500);
    try {
      const id = { id: "work", env: sb.env };
      const mexico = { ...presented, locale: "es-MX", geolocation: { latitude: 19.43, longitude: -99.13 } };
      const berlin = async () => ({ country: "DE", timezone: "Europe/Berlin", latitude: 52.52, longitude: 13.4 });
      const problems = await checkExit(id, { server: gateway.server }, mexico, berlin);
      expect(problems).toContainEqual(expect.stringContaining("exits in DE, but the identity's locale is es-MX"));
      expect(problems).toContainEqual(expect.stringContaining("km from"));
      expect(existsSync(join(dir, "exit-geo.json"))).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
  },
);

it("removes the temporary point when the destination cannot be replaced", async () => {
  const file = join(identityStateDir("work", sb.env), "exit-geo.json");
  mkdirSync(file, { recursive: true });
  const id = { id: "work", env: sb.env };
  await exitPoint(id, { server: gateway.server }, counted("MX", presented.timezone));
  expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
});

it("refuses browser_run_code_unsafe while the identity has a geolocation", async () => {
  const cfg = await upstream().tools.resolveCLIConfigForMCP({ browser: "chrome", userDataDir: `${sb.home}/p` }, {});
  const identity = { id: "work", env: sb.env };
  expect(createEngine(cfg).refuse?.("browser_run_code_unsafe", identity)).toBeUndefined();
  write("exit")();
  expect(createEngine(cfg).refuse?.("browser_run_code_unsafe", identity)).toMatch(
    /refused while identity "work" has a geolocation: .*turno-browser set work --geolocation none, from your own terminal, lifts it/,
  );
});

/** A lookup that answers `country` and counts its calls. */
function counted(country: string, timezone: string) {
  const lookup = async () => {
    lookup.calls++;
    return { country, timezone, latitude: 1.5, longitude: 2.5 };
  };
  lookup.calls = 0;
  return lookup;
}
const gateway = { server: "http://127.0.0.1:9", username: "cust-country-mx", password: "pw" };
const presented = { timezone: "America/Mexico_City" };

it("the launch refusal after browser_run_code_unsafe says how to lift it from your own terminal", () => {
  expect(geolocationLaunchRefusal("work", "exit", true)).toMatch(
    /Restart the server .* or lift it with turno-browser set work --geolocation none, from your own terminal/,
  );
});

it("the exit check looks up again for another user name on the same proxy", async () => {
  const id = { id: "work", env: sb.env };
  const mx = counted("MX", "America/Mexico_City");
  expect(await checkExit(id, gateway, presented, mx)).toEqual([]);
  expect(await checkExit(id, gateway, presented, mx)).toEqual([]);
  expect(mx.calls).toBe(1);
  const de = counted("DE", "Europe/Berlin");
  expect(await checkExit(id, { ...gateway, username: "cust-country-de" }, presented, de)).not.toEqual([]);
  expect(de.calls).toBe(1);
});

it("leaves a folder at the salt path as it is, and then keeps nothing, so a request with no user looks up again", async () => {
  const id = { id: "work", env: sb.env };
  const salt = join(identityStateDir("work", sb.env), "exit-geo.salt");
  mkdirSync(salt, { recursive: true });
  writeFileSync(join(salt, "kept"), "mine");
  const mx = counted("MX", "America/Mexico_City");
  await exitPoint(id, gateway, mx);
  await exitPoint(id, { server: gateway.server }, mx);
  expect(mx.calls).toBe(2);
  expect(await checkExit(id, { server: gateway.server }, presented, mx)).toEqual([]);
  expect(mx.calls).toBe(2);
  expect(readFileSync(join(salt, "kept"), "utf8")).toBe("mine");
});

it("gives the distance note once per set point and exit point, keyed by the salt, and every time without one", async () => {
  const id = { id: "work", env: sb.env };
  const berlin = async () => ({ country: "DE", timezone: "Europe/Berlin", latitude: 52.52, longitude: 13.4 });
  const hamburg = async () => ({ country: "DE", timezone: "Europe/Berlin", latitude: 53.55, longitude: 9.99 });
  const paris = { timezone: "Europe/Berlin", geolocation: { latitude: 48.86, longitude: 2.35 } };
  const madrid = { ...paris, geolocation: { latitude: 40.42, longitude: -3.7 } };
  const proxy = { server: gateway.server };
  const far = async (p: typeof paris, lookup = berlin) =>
    (await checkExit(id, proxy, p, lookup)).filter((l) => l.includes("km from")).length;
  expect([await far(paris), await far(paris), await far(madrid), await far(madrid)]).toEqual([1, 0, 1, 0]);
  const file = join(identityStateDir("work", sb.env), "exit-geo.json");
  expect(JSON.parse(readFileSync(file, "utf8")).distanceNoted).toMatch(/^[0-9a-f]{8}$/);
  expect(readFileSync(file, "utf8")).not.toMatch(/40\.42|3\.7\b/);
  // A new exit point (the next day's lookup) gives it again.
  writeFileSync(file, readFileSync(file, "utf8").replace(/"checkedAt": \d+/, '"checkedAt": 1'));
  expect([await far(madrid, hamburg), await far(madrid, hamburg)]).toEqual([1, 0]);
  // A note that cannot be kept (a folder where its file is written, on every system) comes again, with every line.
  mkdirSync(`${file}.${process.pid}.tmp`);
  const lines = async () => (await checkExit(id, proxy, { ...paris, timezone: "Europe/London" }, hamburg)).length;
  expect([await lines(), await lines()]).toEqual([2, 2]);
  rmSync(`${file}.${process.pid}.tmp`, { recursive: true });
  // No salt (a folder in its place): nothing keyed, so every launch says it.
  rmSync(join(identityStateDir("work", sb.env), "exit-geo.salt"));
  mkdirSync(join(identityStateDir("work", sb.env), "exit-geo.salt"));
  writeFileSync(file, readFileSync(file, "utf8").replace(/"distanceNoted": "[0-9a-f]+",?/, ""));
  expect([await far(paris), await far(paris)]).toEqual([1, 1]);
  expect(readFileSync(file, "utf8")).not.toContain("distanceNoted");
});
