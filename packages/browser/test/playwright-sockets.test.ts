import { chmodSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BackgroundError } from "../src/background-protocol.js";
import { playwrightSocketsDir, serverTempEnv } from "../src/playwright-sockets.js";
import { type Sandbox, expectMode, sandbox } from "./helpers/sandbox.js";

/**
 * Playwright keeps a browser's Unix socket at `<tmpdir>/pw-<8>/browser/<16>.sock` and refuses a
 * path of more than 103 bytes. The background server is started with a short private folder for
 * it when the system's temporary folder is long. Every folder here is in the sandbox, never the
 * real /tmp.
 */

let sb: Sandbox;
let root: string;
beforeEach(() => {
  sb = sandbox();
  root = join(sb.home, "tmp");
  mkdirSync(root);
});
afterEach(() => sb.cleanup());

const UID = process.geteuid?.() ?? 0;
/** A temporary folder `n` bytes long. */
const tmp = (n: number) => `/${"t".repeat(n - 1)}`;
const options = (over: { platform?: NodeJS.Platform; uid?: number } = {}) => ({
  platform: "linux" as const,
  uid: UID,
  root,
  ...over,
});
const mine = () => join(root, `turno-${UID}`);

describe.skipIf(process.platform === "win32")("the socket folder of the background server's browser", () => {
  it("moves the temporary folder, where Chrome on Linux keeps its own socket, even when someone chose Playwright's socket folder", () => {
    expect(serverTempEnv({ TMPDIR: tmp(70) }, options())).toEqual({ PWTEST_SOCKETS_DIR: mine(), TMPDIR: mine() });
    expect(serverTempEnv({ TMPDIR: tmp(70), PWTEST_SOCKETS_DIR: "/mine" }, options())).toEqual({ TMPDIR: mine() });
    expect(serverTempEnv({ TMPDIR: tmp(58), PWTEST_SOCKETS_DIR: "/mine" }, options())).toEqual({});
    expect(serverTempEnv({ TMPDIR: tmp(70) }, options({ platform: "win32" }))).toEqual({});
  });

  it("is set only when the socket path would pass 100 bytes, nobody chose a folder, and the system has Unix sockets", () => {
    // tmpdir + "/pw-xxxxxxxx/browser/xxxxxxxxxxxxxxxx.sock" is 42 bytes longer than tmpdir.
    expect(playwrightSocketsDir({ TMPDIR: tmp(58) }, options())).toBeUndefined();
    expect(playwrightSocketsDir({ TMPDIR: tmp(59) }, options())).toBe(mine());
    // The folder Node's os.tmpdir() finds: TMPDIR, then TMP, then TEMP, then /tmp.
    expect(playwrightSocketsDir({ TMP: tmp(70) }, options())).toBe(mine());
    expect(playwrightSocketsDir({}, options())).toBeUndefined();
    expect(playwrightSocketsDir({ TMPDIR: tmp(70), PWTEST_SOCKETS_DIR: "/mine" }, options())).toBeUndefined();
    expect(playwrightSocketsDir({ TMPDIR: tmp(70) }, options({ platform: "win32" }))).toBeUndefined();
  });

  it("makes a private folder and uses it again", () => {
    const env = { TMPDIR: tmp(70) };
    expect(playwrightSocketsDir(env, options())).toBe(mine());
    expectMode(mine(), 0o700);
    expect(playwrightSocketsDir(env, options())).toBe(mine());
  });

  it("refuses a folder that is not private or not the user's, and leaves it as it was", () => {
    const env = { TMPDIR: tmp(70) };
    mkdirSync(mine());
    chmodSync(mine(), 0o755);
    expect(() => playwrightSocketsDir(env, options())).toThrow(BackgroundError);
    expect(() => playwrightSocketsDir(env, options())).toThrow(/not private.*0755/);
    expect(statSync(mine()).mode & 0o777).toBe(0o755);

    // The folder of another user (this one asks for uid + 1, so the folder's owner is not who asks).
    const theirs = join(root, `turno-${UID + 1}`);
    mkdirSync(theirs);
    chmodSync(theirs, 0o755);
    expect(() => playwrightSocketsDir(env, options({ uid: UID + 1 }))).toThrow(/belongs to another user/);
    expect(statSync(theirs).mode & 0o777).toBe(0o755);
  });

  it("refuses a link or a file where its folder should be", () => {
    const env = { TMPDIR: tmp(70) };
    mkdirSync(join(root, "elsewhere"), { mode: 0o700 });
    symlinkSync(join(root, "elsewhere"), mine());
    expect(() => playwrightSocketsDir(env, options())).toThrow(/is not a folder/);
    const other = options({ uid: UID + 1 });
    writeFileSync(join(root, `turno-${UID + 1}`), "");
    expect(() => playwrightSocketsDir(env, other)).toThrow(/is not a folder/);
  });
});
