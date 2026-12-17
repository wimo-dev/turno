import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, symlinkSync, utimesSync } from "node:fs";
import { existsSync, type PathLike, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userKey } from "../src/exit-geo.js";
import { identityStateDir } from "../src/ids.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

// Hooks after an unlink (a folder where a bad salt was) and a close (a salt read), and in place of a link.
type Hook = ((path: string) => void) | undefined;
const hook = vi.hoisted(() => ({
  afterUnlink: undefined as Hook,
  afterClose: undefined as Hook,
  link: undefined as Hook,
  zeroInodes: false,
  aroundOpen: undefined as ((open: () => number) => number) | undefined,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const over = {
    unlinkSync: (path: PathLike) => fs.unlinkSync(path) ?? hook.afterUnlink?.(String(path)),
    closeSync: (fd: number) => fs.closeSync(fd) ?? hook.afterClose?.(String(fd)),
    linkSync: (from: PathLike, to: PathLike) => (hook.link ?? (() => fs.linkSync(from, to)))(String(to)),
    openSync: ((...a: Parameters<typeof fs.openSync>) =>
      (hook.aroundOpen ?? ((open) => open()))(() => fs.openSync(...a))) as typeof fs.openSync,
    // As a file system without inode numbers reports them.
    lstatSync: ((path: PathLike, options?: object) => {
      const st = fs.lstatSync(path, options as never);
      if (!hook.zeroInodes || !st) return st;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n, dev: 0n });
    }) as typeof fs.lstatSync,
  };
  return { ...fs, ...over, default: { ...fs, ...over } };
});

let sb: Sandbox;
let salt: string;
beforeEach(() => {
  sb = sandbox();
  salt = join(identityStateDir("work", sb.env), "exit-geo.salt");
  mkdirSync(dirname(salt), { recursive: true });
});
afterEach(
  () =>
    sb.cleanup() ??
    Object.assign(hook, {
      afterUnlink: undefined,
      afterClose: undefined,
      link: undefined,
      zeroInodes: false,
      aroundOpen: undefined,
    }),
);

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

it.each([false, true])(
  "keeps a good salt another process made as this one does, on the inode it freed (no inode numbers: %s)",
  (noInodes) => {
    writeFileSync(salt, "short", { mode: 0o600 });
    const good = Buffer.alloc(32, 7);
    hook.zeroInodes = noInodes;
    // After the second read, the one before the unlink (the first is userKey's own), another
    // process unlinks the bad salt, writes its own and links it in: ext4 hands it the same inode.
    let reads = 0;
    hook.afterClose = () => {
      if (++reads < 2) return;
      hook.afterClose = undefined;
      unlinkSync(salt);
      writeFileSync(`${salt}.tmp`, good, { mode: 0o600 });
      linkSync(`${salt}.tmp`, salt);
      unlinkSync(`${salt}.tmp`);
    };
    expect(userKey("work", sb.env, proxy)).toMatch(/^[0-9a-f]{16}$/);
    expect(readFileSync(salt)).toEqual(good);
  },
);

it("says once that a folder without hard links has no salt key", () => {
  const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  hook.link = () => {
    throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
  };
  expect([userKey("work", sb.env, proxy), userKey("work", sb.env, proxy)]).toEqual([null, null]);
  expect(said.mock.calls.filter(([text]) => /takes no hard links \(EXDEV\)/.test(String(text)))).toHaveLength(1);
  said.mockRestore();
});

it("unlinks the salt's temp files left over a minute ago, and only those", () => {
  const dir = dirname(salt);
  const [stale, fresh, other] = [
    ".exit-geo.salt.00112233aabbccdd",
    ".exit-geo.salt.44556677aabbccdd",
    ".exit-geo.salt.old",
  ];
  for (const name of [stale, fresh, other]) writeFileSync(join(dir, name), "x");
  mkdirSync(join(dir, ".exit-geo.salt.8899aabbccddeeff"));
  writeFileSync(join(dir, ".exit-geo.salt.8899aabbccddeeff", "kept"), "x");
  const old = new Date(Date.now() - 120_000);
  for (const name of [stale, other, ".exit-geo.salt.8899aabbccddeeff"]) utimesSync(join(dir, name), old, old);
  expect(userKey("work", sb.env, proxy)).toMatch(/^[0-9a-f]{16}$/);
  expect([stale, fresh, other].map((n) => existsSync(join(dir, n)))).toEqual([false, true, true]);
  expect(existsSync(join(dir, ".exit-geo.salt.8899aabbccddeeff", "kept"))).toBe(true);
});

it("leaves the salt another process linked in after this one's last read found no file", () => {
  writeFileSync(salt, "short", { mode: 0o600 });
  const good = Buffer.alloc(32, 9);
  // The third open is the read right before the unlink: the salt is gone, and then another's is in.
  let opens = 0;
  hook.aroundOpen = (open) => {
    if (++opens !== 3) return open();
    unlinkSync(salt);
    try {
      return open();
    } finally {
      writeFileSync(`${salt}.tmp`, good, { mode: 0o600 });
      linkSync(`${salt}.tmp`, salt);
      unlinkSync(`${salt}.tmp`);
    }
  };
  expect(userKey("work", sb.env, proxy)).toMatch(/^[0-9a-f]{16}$/);
  expect(readFileSync(salt)).toEqual(good);
});
