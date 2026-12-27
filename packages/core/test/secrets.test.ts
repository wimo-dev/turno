import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type DpapiOp,
  type ExecResult,
  NO_SECRET_STORE,
  SecretError,
  describeSecretStore,
  dpapiArgs,
  dpapiDir,
  dpapiFileName,
  dpapiInput,
  KEYCHAIN_PARTS_MAX,
  KEYCHAIN_VALUE_MAX,
  SECURITY_LINE_MAX,
  dpapiStore,
  keychainAddLine,
  keychainBinary,
  keychainPartService,
  keychainWrites,
  requireSecretStore,
  secretHelperStore,
  secretStore,
  securityQuote,
} from "../src/secrets.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

/** A value with every character the `security -i` quoting has to handle. */
const VALUE = `v4l"ue\\ with spaces 'and' $HOME`;

// The fakes are POSIX scripts found on PATH; the Windows store has its own tests below.
describe.skipIf(process.platform === "win32")("secret store, against the fake security and secret-tool", () => {
  for (const platform of ["darwin", "linux"] as const) {
    it(`stores, reads, checks and deletes on ${platform}, value never in argv`, async () => {
      const fake = fakeSecretStore(sb);
      const store = secretStore(sb.env, platform)!;
      expect(store.kind).toBe(platform === "darwin" ? "keychain" : "libsecret");
      expect(await store.get("turno-test/a")).toBeUndefined();
      expect(await store.has("turno-test/a")).toBe(false);
      await store.set("turno-test/a", VALUE);
      expect(fake.read("turno-test/a") === VALUE).toBe(true);
      expect((await store.get("turno-test/a")) === VALUE).toBe(true);
      expect(await store.has("turno-test/a")).toBe(true);
      expect(await store.remove("turno-test/a")).toBe(true);
      expect(await store.remove("turno-test/a")).toBe(false);
      expect(fake.services()).toEqual([]);
    });
  }

  it("takes only a normal exit 1 with no output but GLib warnings for a libsecret miss", async () => {
    // Some machines print a GLib warning on every secret-tool call; a miss is still exit 1.
    const bin = sb.write(
      "warnbin/secret-tool",
      `#!/bin/sh
echo "(secret-tool:4242): GLib-GIO-WARNING **: 10:00:00.000: a warning" >&2
[ -n "$FAKE_LOOKUP_ERROR" ] && echo "secret-tool: Timeout was reached" >&2
[ -n "$FAKE_STDOUT" ] && echo "partial"
[ -n "$FAKE_SIGNAL" ] && kill -TERM $$
exit \${FAKE_EXIT:-1}
`,
      0o755,
    );
    const env = { ...sb.env, PATH: `${join(bin, "..")}:${sb.env.PATH}` };
    const get = (extra: Record<string, string> = {}) => secretStore({ ...env, ...extra }, "linux")!.get("turno-test/w");
    expect(await get()).toBeUndefined();
    await expect(get({ FAKE_LOOKUP_ERROR: "1" })).rejects.toThrow(
      /^cannot resolve keychain:turno-test\/w: secret-tool: Timeout was reached$/,
    );
    // Another code, a signal or output on stdout, each with nothing but a warning on stderr: an error.
    await expect(get({ FAKE_EXIT: "2" })).rejects.toThrow(/: secret-tool exited with 2$/);
    await expect(get({ FAKE_SIGNAL: "1" })).rejects.toThrow(/: secret-tool ended by SIGTERM$/);
    await expect(get({ FAKE_STDOUT: "1" })).rejects.toThrow(/: secret-tool exited with 1$/);
  });

  it("reports a failed write without the value", async () => {
    const fake = fakeSecretStore(sb);
    fake.failWrites(true);
    const err = await secretStore(sb.env, "darwin")!
      .set("turno-test/b", VALUE)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecretError);
    expect(String(err)).not.toContain("v4l");
  });

  it("quotes security -i words", () => {
    expect(securityQuote('a b"c\\d')).toBe('"a b\\"c\\\\d"');
    expect(keychainAddLine("svc", "x")).toBe(
      'add-generic-password -U -a "turno" -s "svc" -w "x" -T /usr/bin/security\n',
    );
    expect(() => keychainAddLine("svc", "two\nlines")).toThrow(/line break/);
  });

  it("stores a value longer than one security line in parts, and replaces and removes them with it", async () => {
    const fake = fakeSecretStore(sb);
    const store = secretStore(sb.env, "darwin")!;
    const long = `${VALUE} \u00e9\u6f22 ${"t".repeat(9000)}`;
    await store.set("turno-test/long", long);
    const parts = fake.services().filter((s) => s !== "turno-test/long");
    expect(parts.length).toBeGreaterThan(1);
    expect((await store.get("turno-test/long")) === long).toBe(true);
    fake.write(parts[0]!, "AAAA");
    await expect(store.get("turno-test/long")).rejects.toThrow(/damaged or incomplete/);
    await store.set("turno-test/long", VALUE);
    expect(fake.services()).toEqual(["turno-test/long"]);
    await store.set("turno-test/long", long);
    expect(await store.remove("turno-test/long")).toBe(true);
    expect(fake.services()).toEqual([]);
  });

  it("keeps a value with a tab or a non-ASCII character in parts, which security would print in hex", async () => {
    const fake = fakeSecretStore(sb);
    const store = secretStore(sb.env, "darwin")!;
    const value = "client\tna\u00efve \u00e9";
    await store.set("turno-test/plain", value);
    expect(fake.services()).toHaveLength(2);
    expect((await store.get("turno-test/plain")) === value).toBe(true);
  });

  it("leaves the old value and no parts behind when a write fails", async () => {
    const fake = fakeSecretStore(sb);
    const store = secretStore(sb.env, "darwin")!;
    await store.set("turno-test/w", VALUE);
    fake.failWrites(true, "turno-test/w");
    await expect(store.set("turno-test/w", "t".repeat(9000))).rejects.toThrow(/did not store/);
    expect(fake.services()).toEqual(["turno-test/w"]);
    expect((await store.get("turno-test/w")) === VALUE).toBe(true);
  });

  it("refuses a head with more parts than a value can have, and still removes the item", async () => {
    const fake = fakeSecretStore(sb);
    const store = secretStore(sb.env, "darwin")!;
    for (const count of [KEYCHAIN_PARTS_MAX + 1, 99_999_999]) {
      fake.write("turno-test/h", `turno-parts:1:0123456789ab:${count}:${"0".repeat(64)}`);
      await expect(store.get("turno-test/h")).rejects.toThrow(/damaged or incomplete/);
      expect(await store.remove("turno-test/h")).toBe(true);
      expect(fake.services()).toEqual([]);
    }
  });

  it("runs /usr/bin/security, and the one on PATH only when tests ask for it", () => {
    const flag = process.env.TURNO_SECURITY_FROM_PATH;
    delete process.env.TURNO_SECURITY_FROM_PATH;
    try {
      fakeSecretStore(sb);
      const { TURNO_SECURITY_FROM_PATH: _, ...env } = sb.env;
      expect(keychainBinary(env, () => true)).toBe("/usr/bin/security");
      expect(keychainBinary(env, () => false)).toBeUndefined();
      expect(keychainBinary(sb.env, () => true)).toBe(join(sb.home, "fakebin", "security"));
    } finally {
      if (flag === undefined) delete process.env.TURNO_SECURITY_FROM_PATH;
      else process.env.TURNO_SECURITY_FROM_PATH = flag;
    }
  });

  it("keeps every security -i line within what security reads as one command", () => {
    const id = "0123456789ab";
    // Quotes and backslashes double when quoted; each CJK character is three UTF-8 bytes.
    const long = `"\\ ${"\u6f22".repeat(3000)} ${'"'.repeat(3000)}`;
    const writes = keychainWrites("svc", long, id);
    for (const w of writes) expect(Buffer.byteLength(w.line)).toBeLessThanOrEqual(SECURITY_LINE_MAX);
    expect(writes.map((w) => w.item)).toEqual([
      ...writes.slice(1).map((_, i) => keychainPartService("svc", id, i + 1)),
      "svc",
    ]);
    expect(keychainWrites("svc", "x", id)).toEqual([{ item: "svc", line: keychainAddLine("svc", "x") }]);
    // A short value that looks like the head of a value in parts is stored in parts too.
    expect(keychainWrites("svc", "turno-parts:1:x", id)).toHaveLength(2);
    expect(() => keychainAddLine("svc", "x".repeat(SECURITY_LINE_MAX))).toThrow(/longer than security reads/);
    expect(() => keychainAddLine("a\nb", "x")).toThrow(/invalid secret name/);
    expect(() => keychainWrites("svc", "x".repeat(KEYCHAIN_VALUE_MAX + 1), id)).toThrow(/over 64 KiB/);
  });

  it("refuses a service name with a line break", async () => {
    fakeSecretStore(sb);
    await expect(secretStore(sb.env, "darwin")!.get("a\nb")).rejects.toThrow(/invalid secret name/);
  });

  it("says what to install when there is no store", () => {
    const env = { ...sb.env, PATH: join(sb.home, "empty") };
    expect(secretStore(env, "darwin")).toBeUndefined();
    expect(() => requireSecretStore(env, "linux")).toThrow(NO_SECRET_STORE);
  });
});

/** A value the Keychain store cannot take (line breaks) and Credential Manager could not (over 2560 bytes). */
const BIG = `${VALUE}\nsecond line \u00e9\u6f22\n${"x".repeat(5000)}`;

const result = (code: number, bytes = Buffer.alloc(0), stderr = ""): ExecResult => ({
  code,
  stdout: bytes.toString("utf8"),
  stderr,
  bytes,
});

/**
 * A stand-in for the PowerShell DPAPI call with the same input contract: it parses the
 * base64 name line, "encrypts" with XOR behind a tag of the name (so a blob only opens for its
 * own name, like DPAPI's entropy), and exits 3 like the script when that check fails.
 */
function fakeDpapi() {
  const calls: { op: DpapiOp; input: Buffer }[] = [];
  const tag = (name: Buffer) => createHash("sha256").update(name).digest().subarray(0, 4);
  const xor = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
  const run = async (op: DpapiOp, input: Buffer): Promise<ExecResult> => {
    calls.push({ op, input });
    const nl = input.indexOf(10);
    if (nl < 0) return result(2);
    const name = Buffer.from(input.subarray(0, nl).toString("ascii"), "base64");
    const data = input.subarray(nl + 1);
    if (op === "Protect") return result(0, Buffer.concat([tag(name), xor(data)]));
    if (!data.subarray(0, 4).equals(tag(name)))
      return result(3, undefined, "CryptographicException: Key not valid for use in specified state.");
    return result(0, xor(data.subarray(4)));
  };
  return { calls, run };
}

describe("Windows store: DPAPI files, PowerShell on stdin", () => {
  it("puts neither the value nor the item name in the PowerShell argv", () => {
    for (const op of ["Protect", "Unprotect"] as const) {
      const args = dpapiArgs(op);
      expect(args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
      expect(args).toHaveLength(5);
      const script = args[4]!;
      expect(script).toContain(`[Security.Cryptography.ProtectedData]::${op}(`);
      expect(script).toContain("DataProtectionScope]::CurrentUser");
      // Data moves only through the raw stdin and stdout streams, never through a cmdlet.
      expect(script).toContain("[Console]::OpenStandardInput()");
      expect(script).toContain("[Console]::OpenStandardOutput()");
      expect(script).not.toMatch(/Write-(Output|Host)|\$input|\$args|\$env:/);
      expect(args.join(" ")).not.toContain("turno-test");
    }
  });

  it("sends the name in base64 on the first stdin line and the bytes after it", () => {
    const input = dpapiInput("turno-test/a b", Buffer.from(VALUE));
    const nl = input.indexOf(10);
    expect(Buffer.from(input.subarray(0, nl).toString("ascii"), "base64").toString()).toBe("turno-test/a b");
    expect(input.subarray(nl + 1).toString()).toBe(VALUE);
  });

  it("stores, reads, checks and deletes; only the encrypted blob reaches the disk", async () => {
    const dir = join(sb.home, "secrets");
    const fake = fakeDpapi();
    const store = dpapiStore(dir, fake.run);
    expect(store.kind).toBe("dpapi");
    expect(describeSecretStore(store)).toBe(`Windows DPAPI, current user (files in ${dir})`);
    expect(await store.get("turno-test/a")).toBeUndefined();
    expect(await store.has("turno-test/a")).toBe(false);
    expect(fake.calls).toEqual([]); // a missing item costs no PowerShell start
    await store.set("turno-test/a", BIG);
    expect(readdirSync(dir)).toEqual([dpapiFileName("turno-test/a")]);
    const text = readFileSync(join(dir, dpapiFileName("turno-test/a")), "utf8");
    expect(text).not.toContain("v4l");
    expect(JSON.parse(text)).toMatchObject({ v: 1, name: "turno-test/a" });
    expect((await store.get("turno-test/a")) === BIG).toBe(true);
    expect(await store.has("turno-test/a")).toBe(true);
    expect(fake.calls.map((c) => c.op)).toEqual(["Protect", "Unprotect"]);
    expect(await store.remove("turno-test/a")).toBe(true);
    expect(await store.remove("turno-test/a")).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("file names are case-safe hashes, so names that differ only in case stay apart", () => {
    expect(dpapiFileName("Token")).toMatch(/^[0-9a-f]{64}\.json$/);
    expect(dpapiFileName("Token")).not.toBe(dpapiFileName("token"));
  });

  it("tells a file it cannot decrypt, a damaged file and a missing PowerShell apart, never with the value", async () => {
    const dir = join(sb.home, "secrets");
    const fake = fakeDpapi();
    const store = dpapiStore(dir, fake.run);
    await store.set("turno-test/a", VALUE);
    // Another item's file copied over this one: DPAPI's entropy (the name) does not match.
    copyFileSync(join(dir, dpapiFileName("turno-test/a")), join(dir, dpapiFileName("turno-test/b")));
    const body = JSON.parse(readFileSync(join(dir, dpapiFileName("turno-test/a")), "utf8"));
    writeFileSync(join(dir, dpapiFileName("turno-test/b")), JSON.stringify({ ...body, name: "turno-test/b" }));
    const denied = await store.get("turno-test/b").catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(SecretError);
    expect(String(denied)).toMatch(/keychain:turno-test\/b: Windows could not decrypt it \(DPAPI\)/);
    writeFileSync(join(dir, dpapiFileName("turno-test/b")), "not json");
    await expect(store.get("turno-test/b")).rejects.toThrow(/its file is damaged/);
    const gone = dpapiStore(dir, async () => result(127, undefined, "spawn powershell.exe ENOENT"));
    const err = await gone.get("turno-test/a").catch((e: unknown) => e);
    expect(String(err)).toMatch(/Windows PowerShell is not available/);
    expect(String(err)).not.toContain("v4l");
  });

  it("writes nothing when DPAPI refuses to encrypt, and leaves no temporary file", async () => {
    const dir = join(sb.home, "secrets");
    const store = dpapiStore(dir, async () => result(1, undefined, "PlatformNotSupportedException: no"));
    const err = await store.set("turno-test/a", VALUE).catch((e: unknown) => e);
    expect(String(err)).toMatch(/DPAPI did not encrypt it: PlatformNotSupportedException/);
    expect(String(err)).not.toContain("v4l");
    expect(() => readdirSync(dir)).toThrow(); // the folder is created only for a write that has a blob
  });

  it("keeps the items in %LOCALAPPDATA%\\turno\\secrets, and has no store without Windows PowerShell", () => {
    expect(dpapiDir({ LOCALAPPDATA: join(sb.home, "Local") })).toBe(join(sb.home, "Local", "turno", "secrets"));
    expect(dpapiDir({ USERPROFILE: sb.home })).toBe(join(sb.home, "AppData", "Local", "turno", "secrets"));
    const env = { ...sb.env, SystemRoot: join(sb.home, "no-windows") };
    expect(secretStore(env, "win32")).toBeUndefined();
    expect(() => requireSecretStore(env, "win32")).toThrow(NO_SECRET_STORE);
  });
});

// The real store, on Windows only (CI's windows-latest). Items go to a temporary folder, never
// to the user's own %LOCALAPPDATA%, and the folder is removed at the end.
describe.runIf(process.platform === "win32")("Windows store: a real DPAPI round trip", () => {
  it("sets, gets, lists and deletes through Windows PowerShell", async () => {
    const local = mkdtempSync(join(tmpdir(), "turno-dpapi-"));
    const name = `turno-test/ci-${randomBytes(6).toString("hex")}`;
    const other = `${name}-other`;
    try {
      const store = secretStore({ ...process.env, LOCALAPPDATA: local }, "win32")!;
      expect(store.kind).toBe("dpapi");
      expect(store.location).toBe(join(local, "turno", "secrets"));
      let t = performance.now();
      await store.set(name, "first value");
      const firstMs = performance.now() - t;
      // A second set replaces the file in place.
      t = performance.now();
      await store.set(name, BIG);
      const setMs = performance.now() - t;
      t = performance.now();
      const back = await store.get(name);
      const getMs = performance.now() - t;
      expect(back === BIG).toBe(true);
      expect(await store.has(name)).toBe(true);
      const dir = join(local, "turno", "secrets");
      expect(readdirSync(dir)).toEqual([dpapiFileName(name)]);
      expect(readFileSync(join(dir, dpapiFileName(name)), "utf8")).not.toContain("second line");
      // The blob is bound to its name: under another name DPAPI refuses it.
      const body = JSON.parse(readFileSync(join(dir, dpapiFileName(name)), "utf8"));
      writeFileSync(join(dir, dpapiFileName(other)), JSON.stringify({ ...body, name: other }));
      await expect(store.get(other)).rejects.toThrow(/Windows could not decrypt it \(DPAPI\)/);
      expect(await store.remove(other)).toBe(true);
      expect(await store.remove(name)).toBe(true);
      expect(await store.get(name)).toBeUndefined();
      expect(readdirSync(dir)).toEqual([]);
      console.log(
        `DPAPI on this runner: first set ${firstMs.toFixed(0)} ms, then for ${Buffer.byteLength(BIG)} bytes set ${setMs.toFixed(0)} ms and get ${getMs.toFixed(0)} ms`,
      );
    } finally {
      rmSync(local, { recursive: true, force: true });
    }
  });
});

/**
 * A secret helper as a person writes one: each item a file in a folder, and every argv it was
 * run with logged next to them, so a test can check the value never went there.
 */
const HELPER = `#!/bin/sh
dir="$(dirname "$0")/items"
mkdir -p "$dir"
printf '%s\\n' "$*" >> "$(dirname "$0")/argv.log"
name=$(printf %s "$2" | sed 's#/#__#g')
case "$1" in
  get) if [ -f "$dir/$name" ]; then cat "$dir/$name"; fi ;;
  set) cat > "$dir/$name" ;;
  remove) rm -f "$dir/$name" ;;
  *) echo "unknown operation $1" >&2; exit 2 ;;
esac
`;

describe.skipIf(process.platform === "win32")("TURNO_SECRET_STORE=command:<helper>", () => {
  const helperEnv = (script = HELPER) => {
    const bin = sb.write("helper/turno-secret-helper", script, 0o755);
    return { env: { ...sb.env, TURNO_SECRET_STORE: `command:${bin}` }, bin };
  };

  it("stores, reads, checks and deletes through the helper, value on stdin and never in argv", async () => {
    const { env, bin } = helperEnv();
    const store = secretStore(env, "linux")!;
    expect(store.kind).toBe("command");
    expect(describeSecretStore(store)).toBe(`secret helper ${bin}`);
    expect(await store.get("turno-browser/vault/work/github")).toBeUndefined();
    expect(await store.has("turno-browser/vault/work/github")).toBe(false);
    await store.set("turno-browser/vault/work/github", VALUE);
    expect(await store.get("turno-browser/vault/work/github")).toBe(VALUE);
    expect(await store.has("turno-browser/vault/work/github")).toBe(true);
    expect(await store.remove("turno-browser/vault/work/github")).toBe(true);
    expect(await store.remove("turno-browser/vault/work/github")).toBe(false);
    expect(await store.get("turno-browser/vault/work/github")).toBeUndefined();
    const argv = readFileSync(join(sb.home, "helper", "argv.log"), "utf8");
    expect(argv).toContain("set turno-browser/vault/work/github");
    expect(argv).not.toContain("v4l");
  });

  it("is what requireSecretStore returns, on every platform's default", () => {
    const { env } = helperEnv();
    for (const platform of ["darwin", "linux", "win32"] as const)
      expect(requireSecretStore(env, platform).kind).toBe("command");
    expect(secretStore({ ...env, TURNO_SECRET_STORE: "system" }, "linux")?.kind).not.toBe("command");
  });

  it("reports a failing helper by its operation and exit status only, never its output", async () => {
    // A helper that echoes what it was given (the value, on stdin for set) on stderr and stdout.
    const { env } = helperEnv(`#!/bin/sh
in=$(cat)
echo "denied: $in" >&2
echo "denied: $in"
exit 3
`);
    const store = secretStore(env, "linux")!;
    const marker = randomBytes(12).toString("hex");
    const get = await store.get("api-token").catch((e: Error) => e.message);
    expect(get).toBe("cannot resolve keychain:api-token: the secret helper failed (get): exit 3");
    const set = await store.set("api-token", `{"password":"${marker}"}`).catch((e: Error) => e.message);
    expect(set).toBe("the secret helper did not store api-token: exit 3");
    expect(String(set)).not.toContain(marker);
  });

  it("refuses a value it does not understand, a relative path and a missing helper", () => {
    const bad = (value: string) => () => secretStore({ ...sb.env, TURNO_SECRET_STORE: value }, "linux");
    expect(bad("vault")).toThrow(
      /TURNO_SECRET_STORE is "vault": use system, or command:<absolute path of a secret helper>/,
    );
    expect(bad("command:bin/helper")).toThrow(/needs the absolute path of the helper, not "bin\/helper"/);
    expect(bad(`command:${join(sb.home, "nope")}`)).toThrow(/no secret helper at .*nope/);
  });

  it("refuses a helper it cannot run: a file without the execute bit, or a folder", () => {
    const plainFile = sb.write("helper/not-executable", HELPER, 0o644);
    const use = (bin: string) => () => secretStore({ ...sb.env, TURNO_SECRET_STORE: `command:${bin}` }, "linux");
    expect(use(plainFile)).toThrow(/TURNO_SECRET_STORE: the secret helper .*not-executable is not executable/);
    expect(use(join(sb.home, "helper"))).toThrow(/TURNO_SECRET_STORE: .*helper is a folder, not a secret helper/);
  });

  it("ends a helper that does not answer in time, with what it started, and says it timed out", async () => {
    // A wrapper script whose child keeps stdout open: ending the script alone would not end the call.
    const bin = sb.write(
      "helper/slow-helper",
      `#!/bin/sh\nsleep 30 &\necho $! > "$(dirname "$0")/child.pid"\nwait\n`,
      0o755,
    );
    const store = secretHelperStore(bin, sb.env, { timeoutMs: 300 });
    const started = Date.now();
    await expect(store.get("api-token")).rejects.toThrow(
      /the secret helper failed \(get\): no answer within 0\.3 s, so turno ended it/,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    const child = Number(readFileSync(join(sb.home, "helper", "child.pid"), "utf8"));
    await expect.poll(() => alive(child), { timeout: 3_000 }).toBe(false);
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
