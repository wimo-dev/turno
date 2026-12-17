import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

async function json(args: string[], env = sb.env) {
  const io = fakeIo(env);
  expect(await cli(api).run("set", [...args, "--json"], io)).toBe(0);
  return JSON.parse(io.lines.join("\n")).settings;
}
const refused = (args: string[], message: RegExp, env = sb.env) =>
  expect(cli(api).run("set", args, fakeIo(env))).rejects.toThrow(message);

/** An unpacked extension folder in the sandbox, of the given manifest version. */
function folder(name: string, version = 3): string {
  const dir = join(sb.home, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: version, name, version: "1.0" }));
  return dir;
}

describe("the person's own extensions on the command line", () => {
  it("set adds and removes folders in format 18, and refuses what Chrome would not run", async () => {
    const [one, two] = [folder("one"), folder("two")];
    expect(await json(["work", "--extension", one, "--extension", two])).toMatchObject({
      extensions: [one, two],
      version: 18,
    });
    expect((await json(["work", "--no-extension", one])).extensions).toEqual([two]);
    expect((await json(["work", "--no-extensions"])).extensions).toBeUndefined();
    await refused(["work", "--extension", folder("old", 2)], /Chrome no longer runs Manifest V2 extensions/);
    await refused(["work", "--extension", "one"], /is not an absolute path/);
    await refused(["work", "--extension", sb.home], /has no manifest.json/);
    await json(["work", "--extension", one]);
    await refused(["work", "--engine", "lightpanda"], /extensions does not go with the lightpanda engine/);
    // A policy that turns them off keeps the stored list, which then loads nothing, and refuses a new one.
    expect((await json(["work", "--disable", "extensions"])).extensions).toEqual([one]);
    await refused(["work", "--extension", two], /policy.disabled has "extensions"/);
  });

  it("refuses adding one in an agent session, lets removing through, and never exports them", async () => {
    const agent = { ...sb.env, CLAUDECODE: "1" };
    await refused(["work", "--extension", folder("one")], /only in your own terminal, not in an agent session/, agent);
    expect(api.checkIdentitySettings("work", sb.env).settings?.extensions).toBeUndefined();
    await json(["work", "--extension", folder("one")]);
    expect((await json(["work", "--no-extensions"], agent)).extensions).toBeUndefined();
    const plan = planSettings({ extensions: [folder("one")] }, undefined);
    expect(plan.patch).toEqual({});
    expect(plan.leftOut).toEqual([{ key: "extensions", why: expect.stringMatching(/the folders are this machine's/) }]);
  });
});
