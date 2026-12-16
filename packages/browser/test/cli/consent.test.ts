import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { consented } from "../../src/consent.js";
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

async function json(cmd: string, args: string[], env = sb.env) {
  const io = fakeIo(env);
  expect(await cli(api).run(cmd, [...args, "--json"], io)).toBe(0);
  return JSON.parse(io.lines.join("\n"));
}

const refused = (cmd: string, args: string[], message: RegExp, env = sb.env) =>
  expect(cli(api).run(cmd, args, fakeIo(env))).rejects.toThrow(message);

describe("consent on the command line", () => {
  it("set writes full in format 17, show says where it comes from, and off removes it", async () => {
    expect((await json("set", ["work", "--consent", "full"])).settings).toMatchObject({ consent: "full", version: 17 });
    expect((await json("show", ["work"])).effective.consent).toMatchObject({ value: "full", origin: "identity.json" });
    expect((await json("set", ["work", "--consent", "off"])).settings.consent).toBeUndefined();
    const io = fakeIo(sb.env);
    await cli(api).run("show", ["work"], io);
    expect(io.lines.join("\n")).toContain(
      "consent: off (default; only turno-browser set work --consent full, run in your own terminal, turns it on)",
    );
    expect(io.lines.join("\n")).toContain("typeCodes: off (default; only turno-browser set work --type-codes");
    await refused("set", ["work", "--consent", "maybe"], /--consent takes full or off/);
    await refused("add", ["home", "--consent", "full"], /consent/);
  });

  it("refuses full in an agent session, and lets off through there", async () => {
    const agent = { ...sb.env, CLAUDECODE: "1" };
    await refused("set", ["work", "--consent", "full"], /only in your own terminal, not in an agent session/, agent);
    expect(api.checkIdentitySettings("work", sb.env).settings?.consent).toBeUndefined();
    await json("set", ["work", "--consent", "full"]);
    expect((await json("set", ["work", "--consent", "off"], agent)).settings.consent).toBeUndefined();
  });

  it("loses to a policy that forbids it", async () => {
    await json("set", ["work", "--consent", "full"]);
    await json("set", ["work", "--disable", "consent"]);
    const forbidden = (await json("show", ["work"])).effective.consent;
    expect(forbidden).toMatchObject({ value: "off", origin: "auto: the policy forbids it" });
    await refused("set", ["work", "--consent", "full"], /policy.disabled has "consent"/);
    // What the server decides from: a stored consent the policy forbids has no effect.
    const full = { ...api.checkIdentitySettings("work", sb.env).settings!, consent: "full" as const };
    expect(consented(full, undefined)).toBe(true);
    expect(consented(full, { disabled: ["consent"] })).toBe(false);
    expect(consented(full, { disabled: ["type_codes"] })).toBe(true);
  });
});
