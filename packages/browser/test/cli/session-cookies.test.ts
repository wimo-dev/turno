import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { writeSessionCookieNote } from "../../src/session-cookies.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeIo, real } from "./helpers.js";

/** keepSessionCookies on the command line: set writes it, show and status report what it changes. */

let sb: Sandbox;
let api: BrowserFunctions;
beforeEach(async () => {
  sb = sandbox();
  api = await real();
});
afterEach(() => sb.cleanup());

async function run(cmd: string, args: string[]) {
  const io = fakeIo(sb.env);
  expect(await cli(api).run(cmd, args, io)).toBe(0);
  return io.lines.join("\n");
}

describe("session cookies on the command line", () => {
  it("says when a sign-in ends with Chrome, and that it is kept once the setting is on", async () => {
    api.addIdentity("shop", sb.env);
    await run("set", ["shop", "--health-url", "https://portal.example.com/home", "--health-text", "Sign out"]);
    expect(await run("show", ["shop"])).not.toContain("session cookies");

    writeSessionCookieNote("shop", sb.env, ["example.com", "cdn.example.net"]);
    const warned = await run("show", ["shop"]);
    expect(warned).toMatch(
      /session cookies +the sign-in on portal\.example\.com uses cookies that end when Chrome closes/,
    );
    expect(warned).toContain("set shop --keep-session-cookies true keeps them");
    const status = JSON.parse(await run("status", ["shop", "--json"]));
    expect(status.identities[0].sessionCookies).toMatchObject({ kept: false, endWithChrome: ["portal.example.com"] });

    await run("set", ["shop", "--keep-session-cookies", "true"]);
    const shown = JSON.parse(await run("show", ["shop", "--json"]));
    expect(shown.settings).toMatchObject({ version: 15, keepSessionCookies: true });
    expect(shown.sessionCookies).toEqual({ kept: true, endWithChrome: [] });
    expect(await run("status", ["shop"])).toMatch(
      /session cookies +kept when Chrome closes \(Chrome's session restore, without the last session's tabs\)\n/,
    );

    await run("set", ["shop", "--keep-session-cookies", ""]);
    expect(JSON.parse(await run("show", ["shop", "--json"])).settings.keepSessionCookies).toBeUndefined();
  });
});
