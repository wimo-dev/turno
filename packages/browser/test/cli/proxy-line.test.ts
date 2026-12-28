import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import type { VaultInput } from "../../src/cli/context.js";
import { parseProxyLine } from "../../src/cli/proxy-line.js";
import { type FakeSecretStore, fakeSecretStore } from "../helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeIo, real } from "./helpers.js";

const PASS = "Pr0xy-pa55:with@signs";
let sb: Sandbox;
let store: FakeSecretStore;
let api: BrowserFunctions;
beforeEach(async () => {
  sb = sandbox();
  store = fakeSecretStore(sb);
  api = await real();
  api.addIdentity("net", sb.env);
});
afterEach(() => sb.cleanup());

/** `set net ...` with a hidden prompt (`tty`) or stdin that answers `answer`; what it asked. */
async function set(args: string[], answer: string, tty = true) {
  const asked: string[] = [];
  const input: VaultInput = {
    isTty: () => tty,
    hidden: async (prompt) => (asked.push(prompt), answer),
    visible: async () => "",
    stdin: async () => `${answer}\n`,
  };
  const io = fakeIo(sb.env);
  const code = await cli(api, { input }).run("set", ["net", ...args], io);
  const file = readFileSync(api.identitySettingsPath("net", sb.env), "utf8");
  return { code, asked, file, out: io.lines.join("\n") };
}

describe("set --proxy", () => {
  it("splits a line: the last @ ends the sign-in, the first : ends the user name, http:// by default", () => {
    // Without an @, a host:port: one with a dot, an address or localhost; a one-word host is not guessed.
    for (const line of ["127.0.0.1:3128", "[::1]:3128", "localhost:3128", "socks5://proxy.example.com"])
      expect(parseProxyLine(line).server).toMatch(/^[a-z0-9]+:\/\/[^@]+$/);
    const server = "http://proxy.example.com:8080";
    expect(parseProxyLine(`alice:${PASS}@proxy.example.com:8080`)).toEqual({
      server,
      username: "alice",
      password: PASS,
    });
    expect(parseProxyLine("https://proxy.example.com:443")).toEqual({ server: "https://proxy.example.com:443" });
    // Other shapes may hold a password: refused without repeating any of the line.
    for (const line of [
      "proxy.example.com:8080:alice:S3cretPw",
      "alice:S3cretPw",
      "http://alice:S3cretPw",
      "alice:12345",
      "alice:S3cretPw@proxy.example.com:99999",
    ])
      expect(() => parseProxyLine(line)).toThrow(/^(?!.*(S3cret|alice)).*reads another way/);
  });

  it("asks for the password hidden, stores it, and keeps only the reference in identity.json", async () => {
    const [r, server] = [await set(["--proxy", "alice@proxy.example.com:8080"], PASS), "http://proxy.example.com:8080"];
    expect([r.code, r.asked]).toEqual([0, [`password of alice at ${server} (input hidden): `]]);
    expect(JSON.parse(r.file).proxy).toEqual({ server, username: "alice", password: "keychain:net-proxy" });
    expect(store.services().map((s) => store.read(s))).toContain(PASS);
    expect([r.file, r.out].some((t) => t.includes(PASS))).toBe(false);
  });

  it("reads the whole line with -, from stdin too, and a proxy with no user asks nothing", async () => {
    expect((await set(["--proxy", "-"], `alice:${PASS}@proxy.example.com:8080`, false)).code).toBe(0);
    expect(JSON.parse(readFileSync(api.identitySettingsPath("net", sb.env), "utf8")).proxy.username).toBe("alice");
    const open = await set(["--proxy", "socks5://127.0.0.1:1080"], "unused");
    expect([open.asked, JSON.parse(open.file).proxy]).toEqual([[], { server: "socks5://127.0.0.1:1080" }]);
  });

  it("refuses a password in the argument and a line the settings refuse, and stores nothing", async () => {
    await expect(set(["--proxy", `alice:${PASS}@proxy.example.com:8080`], "")).rejects.toThrow(
      /no password in the argument.*--proxy -/,
    );
    await expect(set(["--proxy", "alice@proxy.example.com:8080", "--proxy-server", "off"], PASS)).rejects.toThrow(
      /does not go with the other --proxy flags/,
    );
    await expect(set(["--proxy", "socks5://alice@127.0.0.1:1080"], PASS)).rejects.toThrow(/cannot sign in to a SOCKS/);
    const shaped = "proxy.example.com:8080:alice:S3cretPw";
    for (const args of [
      ["--proxy", shaped],
      ["--proxy", "-"],
    ])
      await expect(set(args, shaped)).rejects.toThrow(/^(?!.*S3cret).*reads another way/);
    expect(store.services()).toEqual([]);
  });

  it("checks --consent before it asks for the password, and stores nothing", async () => {
    const asked: string[] = [];
    const input: VaultInput = {
      isTty: () => true,
      hidden: async (prompt) => (asked.push(prompt), PASS),
      visible: async () => "",
      stdin: async () => `${PASS}\n`,
    };
    await expect(
      cli(api, { input }).run(
        "set",
        ["net", "--proxy", "alice@proxy.example.com:8080", "--consent", "maybe"],
        fakeIo(sb.env),
      ),
    ).rejects.toThrow(/--consent takes full or off/);
    expect([asked, store.services()]).toEqual([[], []]);
  });

  it("refuses every proxy flag in an agent session, the password unasked and nothing written", async () => {
    const before = readFileSync(api.identitySettingsPath("net", sb.env), "utf8");
    sb.env.CLAUDECODE = "1";
    for (const args of [
      ["--proxy", "alice@proxy.example.com:8080"],
      ["--proxy-server", "http://proxy.example.com:8080"],
      ["--proxy-username", "alice"],
      ["--proxy-password", "keychain:other"],
      ["--no-proxy"],
    ])
      await expect(set(args, PASS)).rejects.toThrow(/--proxy, --proxy-server, .*not in an agent session/);
    // `add` on an existing identity, or a new one, the same.
    for (const id of ["net", "fresh"])
      await expect(
        cli(api).run("add", [id, "--proxy-server", "http://p.example.com:8080"], fakeIo(sb.env)),
      ).rejects.toThrow(/not in an agent session/);
    expect(api.identityExists("fresh", sb.env)).toBe(false);
    expect([readFileSync(api.identitySettingsPath("net", sb.env), "utf8"), store.services()]).toEqual([before, []]);
  });
});
