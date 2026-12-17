import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createEngine } from "../src/engine.js";
import { exitPoint } from "../src/exit-geo.js";
import { identityStateDir } from "../src/ids.js";
import { upstream } from "../src/upstream.js";
import { launchGeolocation } from "../src/geolocation.js";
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
  expect(write({ latitude: 19.43, longitude: -99.13, accuracy: 50 })()).toMatchObject({ version: 18 });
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
  expect(await exitPoint(id, proxy, at(19.43, -99.13))).toEqual({ latitude: 19.43, longitude: -99.13 });
  // The point is kept: the next launch does not ask again.
  expect(await exitPoint(id, proxy, failing)).toEqual({ latitude: 19.43, longitude: -99.13 });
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

it("refuses browser_run_code_unsafe while the identity has a geolocation", async () => {
  const cfg = await upstream().tools.resolveCLIConfigForMCP({ browser: "chrome", userDataDir: `${sb.home}/p` }, {});
  const identity = { id: "work", env: sb.env };
  expect(createEngine(cfg).refuse?.("browser_run_code_unsafe", identity)).toBeUndefined();
  write("exit")();
  expect(createEngine(cfg).refuse?.("browser_run_code_unsafe", identity)).toMatch(
    /refused while identity "work" has a geolocation: .*turno-browser set work --geolocation none, from your own terminal, lifts it/,
  );
});
