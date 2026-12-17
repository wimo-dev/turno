import { afterEach, beforeEach, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { planSettings } from "../../src/session-export.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeIo, real } from "./helpers.js";

let sb: Sandbox;
let api: BrowserFunctions;
beforeEach(async () => {
  sb = sandbox();
  api = await real();
  api.addIdentity("work", sb.env);
});
afterEach(() => sb.cleanup());

async function json(args: string[]) {
  const io = fakeIo(sb.env);
  expect(await cli(api).run("set", [...args, "--json"], io)).toBe(0);
  return JSON.parse(io.lines.join("\n")).settings;
}
const refused = (args: string[], message: RegExp, env = sb.env) =>
  expect(cli(api).run("set", args, fakeIo(env))).rejects.toThrow(message);

it("set --geolocation stores coordinates or exit in format 18, only from the person's own terminal", async () => {
  expect(await json(["work", "--geolocation", "19.43,-99.13,50"])).toMatchObject({
    geolocation: { latitude: 19.43, longitude: -99.13, accuracy: 50 },
    version: 18,
  });
  expect((await json(["work", "--geolocation", "exit"])).geolocation).toBe("exit");
  await refused(["work", "--geolocation", "91,0"], /geolocation must be "exit" or/);
  await refused(["work", "--geolocation", "19.43,-99.13,0"], /accuracy must be 1 to 100000 meters/);
  await refused(["work", "--geolocation", "here"], /takes <latitude>,<longitude>/);
  await refused(["work", "--engine", "lightpanda"], /geolocation does not go with the lightpanda engine/);
  const agent = { ...sb.env, CLAUDECODE: "1" };
  await refused(["work", "--geolocation", "none"], /only in your own terminal, not in an agent session/, agent);
  expect((await json(["work", "--geolocation", "none"])).geolocation).toBeUndefined();
  expect(planSettings({ geolocation: "exit" }, undefined).leftOut).toEqual([
    { key: "geolocation", why: expect.stringMatching(/only turno-browser set <id> --geolocation/) },
  ]);
});
