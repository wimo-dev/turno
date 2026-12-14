import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { backgroundDir } from "../../src/background-state.js";
import { browserDo } from "../../src/cli/do.js";
import { identityDir } from "../../src/ids.js";
import { identitySettingsPath, writeIdentitySettings } from "../../src/settings.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { ctx, fakeIo } from "./helpers.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

describe("do tools and call <tool> --help", () => {
  it("read the identity's tools with its policy applied, and start no background server or browser", async () => {
    // The identity's browser leaves a file behind if anything launches it.
    const launched = join(sb.home, "launched");
    const browser = sb.write("fake-chrome", `#!/bin/sh\ntouch '${launched}'\n`, 0o755);
    mkdirSync(identityDir("shop", sb.env), { recursive: true });
    writeIdentitySettings("shop", { browser, policy: { disabled: ["login"] } }, sb.env);
    const c = ctx({} as BrowserFunctions);
    const io = fakeIo(sb.env);
    expect(await browserDo(c, ["shop", "tools"], io)).toBe(0);
    const listed = io.lines.filter((l) => /^browser_(navigate|login) /.test(l)).map((l) => l.replace(/ +/g, " "));
    expect(listed).toEqual(["browser_navigate Navigate to a URL"]);
    expect(io.lines).toContain(
      'refused: browser_login is disabled by the policy of browser identity "shop": "login" is in its disabled list.',
    );
    expect(await browserDo(c, ["shop", "call", "browser_tabs", "--help"], io)).toBe(0);
    expect(io.lines.some((l) => /^ {2}action +"list" \| "new" \| "close" \| "select", required\. /.test(l))).toBe(true);
    await expect(browserDo(c, ["shop", "call", "browser_login", "--help"], io)).rejects.toThrow(
      /browser_login is disabled by the policy/,
    );
    // A parameter with a default is optional, with its default.
    expect(await browserDo(c, ["shop", "call", "browser_mouse_wheel", "--help"], io)).toBe(0);
    expect(io.lines.some((l) => /^ {2}deltaX +number, optional, default 0\. /.test(l))).toBe(true);
    expect(existsSync(launched)).toBe(false);
    expect(existsSync(join(backgroundDir("shop", sb.env), "server.json"))).toBe(false);
  });

  it("fails on an identity.json that is not valid, naming it", async () => {
    mkdirSync(identityDir("shop", sb.env), { recursive: true });
    writeFileSync(identitySettingsPath("shop", sb.env), '{"region":"nowhere","policy":{"disabled":["login"]}}');
    await expect(browserDo(ctx({} as BrowserFunctions), ["shop", "tools"], fakeIo(sb.env))).rejects.toThrow(
      /identity\.json of "shop" \(.*shop\.json\) is invalid: region "nowhere"/,
    );
  });
});
