import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { type PathLike, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userKey } from "../src/exit-geo.js";
import { identityStateDir } from "../src/ids.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

// A hook after each unlink, to put a folder where a bad salt was.
const hook = vi.hoisted(() => ({ afterUnlink: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const unlink = (path: PathLike) => {
    fs.unlinkSync(path);
    hook.afterUnlink?.(String(path));
  };
  return { ...fs, unlinkSync: unlink, default: { ...fs, unlinkSync: unlink } };
});

let sb: Sandbox;
let salt: string;
beforeEach(() => {
  sb = sandbox();
  salt = join(identityStateDir("work", sb.env), "exit-geo.salt");
  mkdirSync(dirname(salt), { recursive: true });
});
afterEach(() => sb.cleanup() ?? (hook.afterUnlink = undefined));

const proxy = { server: "http://127.0.0.1:9", username: "u" };

// Windows has no 0600 to check, and root reads a 0000 file.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "makes a salt that is short, loose, unreadable or a link again",
  () => {
    const first = userKey("work", sb.env, proxy);
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(first).not.toBe(createHash("sha256").update(proxy.username).digest("hex").slice(0, 16));
    expect(userKey("work", sb.env, proxy)).toBe(first);
    const keys = new Set([first]);
    for (const make of [
      () => writeFileSync(salt, "short"),
      () => chmodSync(salt, 0o644),
      () => chmodSync(salt, 0o000),
      () => unlinkSync(salt) ?? symlinkSync(join(sb.home, "nowhere"), salt),
    ]) {
      make();
      keys.add(userKey("work", sb.env, proxy));
      const st = lstatSync(salt);
      expect([st.isFile(), st.size, st.mode & 0o777]).toEqual([true, 32, 0o600]);
    }
    expect(keys.size).toBe(5);
  },
);

it("leaves a folder that appears where a bad salt was unlinked, with what it holds, and has no key", () => {
  writeFileSync(salt, "short", { mode: 0o600 });
  hook.afterUnlink = (path) =>
    path === salt && writeFileSync(join(mkdirSync(salt, { recursive: true })!, "kept"), "mine");
  expect(userKey("work", sb.env, proxy)).toBeNull();
  expect(readFileSync(join(salt, "kept"), "utf8")).toBe("mine");
});

it("processes that make the salt at the same moment all end with the same key", async () => {
  // Each loads the built module, and every write takes 50 ms (a slow disk), so the others meet a
  // salt still being written; then all wait for the same instant before they ask.
  const at = Date.now() + 2000;
  const script = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const write = fs.writeFileSync;
fs.writeFileSync = (file, data, options) => {
  write(file, "", options);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  write(file, data, { ...options, flag: "w" });
};
syncBuiltinESMExports();
const { userKey } = await import(${JSON.stringify(new URL("../dist/exit-geo.js", import.meta.url).href)});
while (Date.now() < ${at});
process.stdout.write(String(userKey("work", process.env, ${JSON.stringify(proxy)})));`;
  const run = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: sb.env });
  const keys = (await Promise.all(Array.from({ length: 12 }, run))).map((r) => r.stdout);
  expect(new Set(keys)).toEqual(new Set([userKey("work", sb.env, proxy)]));
  expect(keys[0]).toMatch(/^[0-9a-f]{16}$/);
}, 60_000);
