import { afterEach, beforeEach, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { standaloneHost } from "../../src/cli/context.js";
import type { ServedIdentity } from "../../src/doctor.js";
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

/** A server as turno reads it from mcp.toml: `captureCover` from its flag, else its environment. */
const served = (captureCover?: string): ServedIdentity => ({
  name: "browser-work",
  identity: "work",
  exclusive: false,
  scope: "user",
  ...(captureCover ? { captureCover } : {}),
});

const show = async (servers: ServedIdentity[], json = false) => {
  const io = fakeIo(sb.env);
  const host = { ...standaloneHost(), servers: () => servers };
  await cli(api, {}, host).run("show", ["work", ...(json ? ["--json"] : [])], io);
  return io.lines.join("\n");
};

it("show says when a server's screenshots do not cover secret fields, and that they do by default", async () => {
  const off = await show([served("off")]);
  expect(off).toMatch(
    /capture cover +off in \[server\.browser-work\]: screenshots show password, one-time code, card, secret and vault fields as the page does/,
  );
  expect(JSON.parse(await show([served("off")], true)).captureCover).toEqual({
    off: true,
    servers: ["browser-work"],
  });
  const on = await show([served()]);
  expect(on).toMatch(/capture cover +on \(screenshots cover secret fields; --capture-cover off/);
  expect(JSON.parse(await show([served()], true)).captureCover).toEqual({ off: false, servers: [] });
});
