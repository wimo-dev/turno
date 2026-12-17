import { afterEach, beforeEach, expect, it } from "vitest";
import { exitPoint } from "../src/exit-geo.js";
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
    { key: "geolocation", why: expect.stringMatching(/decided on each machine/) },
  ]);
});

it("exit denies the location to every site, over any grant, without a proxy or an exit point", async () => {
  const id = { id: "work", env: sb.env };
  const grant = { geolocation: { grant: ["https://maps.example"] } };
  expect(await launchGeolocation(id, "exit", undefined, grant)).toEqual({ permissions: { geolocation: "deny" } });
  const proxy = { server: "http://127.0.0.1:9" };
  const failing = () => Promise.reject(new Error("refused"));
  expect(await exitPoint(id, proxy, failing)).toEqual({ error: "the exit lookup failed (refused)" });
  const found = () =>
    Promise.resolve({ country: "MX", timezone: "America/Mexico_City", latitude: 19.43, longitude: -99.13 });
  expect(await exitPoint(id, proxy, found)).toEqual({ latitude: 19.43, longitude: -99.13 });
  // The point is kept: the next launch does not ask again.
  expect(await exitPoint(id, proxy, failing)).toEqual({ latitude: 19.43, longitude: -99.13 });
});
