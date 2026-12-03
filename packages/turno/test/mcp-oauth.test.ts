import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { command as mcp } from "../src/cli/commands/mcp.js";
import { login, logout, readPasted } from "../src/cli/commands/mcp-oauth.js";
import { type RemoteServer, parseManifest } from "../src/core/manifest.js";
import { paths } from "../src/core/paths.js";
import { keychainResolver, secretStore } from "../src/core/secrets.js";
import { DescriptionCache } from "../src/mcpd/cache.js";
import { DefaultConnector } from "../src/mcpd/connectors.js";
import { Gateway } from "../src/mcpd/gateway.js";
import { InstanceManager } from "../src/mcpd/instances.js";
import {
  type OAuthRecord,
  OAuthSession,
  type SessionOptions,
  checkIssuerParam,
  flushBeforeExit,
  oauthService,
  parseRecord,
} from "../src/mcpd/oauth.js";
import { ensureToken } from "../src/mcpd/state.js";
import { profileToken } from "../src/mcpd/tokens.js";
import { fakeIo } from "./helpers/cli.js";
import { withFreePort } from "./helpers/net.js";
import { type FakeSecretStore, fakeSecretStore } from "./helpers/fake-secret-store.js";
import {
  type AuthServerOptions,
  type FakeAuthServer,
  type FakeResourceServer,
  approve,
  fakeAuthServer,
  fakeResourceServer,
} from "./helpers/oauth-fakes.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";
import { waitFor } from "./helpers/wait.js";

const TOKEN = "test-token";

let sb: Sandbox;
let keys: FakeSecretStore;
let as: FakeAuthServer;
let rs: FakeResourceServer;
let gw: Gateway | undefined;
let manager: InstanceManager | undefined;
let clients: Client[] = [];
let oauthLog: string[] = [];

async function setup(o: AuthServerOptions = {}, extraToml = ""): Promise<void> {
  as = await fakeAuthServer(o);
  rs = await fakeResourceServer(as);
  writeToml(`[server.rem]\nurl = ${JSON.stringify(rs.url)}\nauth = "oauth"\n${extraToml}`);
}

function writeToml(text: string): void {
  const file = paths(sb.env).mcpFile;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const toml = () => readFileSync(paths(sb.env).mcpFile, "utf8");
const record = (variant = "default"): OAuthRecord | undefined => parseRecord(keys.read(oauthService("rem", variant)));
const server = (): RemoteServer => parseManifest(toml()).servers.rem as RemoteServer;

type Stdin = PassThrough & { isTTY?: boolean };

/** `turno mcp login`, with the test playing the browser on the printed link. */
const cliLogin = (...args: string[]) => loginWith(args, approve);

/**
 * `turno mcp login --no-browser`; `answer` gets the printed link, as a browser here (approve)
 * or on another machine (the test pastes the address it ends on into `stdin`).
 */
async function loginWith(
  args: string[],
  answer: (url: string) => Promise<void>,
  stdin: Stdin = new PassThrough(),
  env: NodeJS.ProcessEnv = sb.env,
): Promise<{ code: number; lines: string[] }> {
  const io = fakeIo(env);
  const run = login(["rem", "--no-browser", ...args], io, { stdin });
  const failed = run.then(
    () => undefined,
    (err: Error) => err,
  );
  const url = await waitFor<string | undefined>(
    async () =>
      io.lines.find((l) => l.includes("/authorize?")) ??
      ((await Promise.race([failed, Promise.resolve("pending")])) !== "pending" ? "failed" : undefined),
    "the authorization link",
  );
  if (url === undefined) throw new Error("no authorization link");
  if (url === "failed") throw await failed;
  await answer(url);
  return { code: await run, lines: [...io.lines, ...io.errors] };
}

/** A browser on another machine: it follows the link and ends on its own 127.0.0.1, where nothing listens. */
async function endsOn(url: string): Promise<string> {
  const res = await fetch(url, { redirect: "manual" });
  const to = res.headers.get("location");
  if (res.status !== 302 || !to) throw new Error(`the authorization server refused: HTTP ${res.status}`);
  return to;
}

function sessionOpts(extra: Partial<SessionOptions> = {}): SessionOptions {
  return {
    store: () => secretStore(sb.env),
    resolve: keychainResolver(sb.env),
    log: (l) => oauthLog.push(l),
    ...extra,
  };
}

/**
 * mcpd with the current mcp.toml; a new call stands for a restarted daemon (no memory). With
 * `reachable`, it uses the state folder's master token and writes its port there, so CLI
 * commands that talk to a running mcpd find this one.
 */
async function boot(reachable = false): Promise<number> {
  await stopGateway();
  const manifest = parseManifest(toml());
  manager = new InstanceManager({
    cache: new DescriptionCache(join(sb.home, "cache")),
    connector: new DefaultConnector({
      resolve: keychainResolver(sb.env),
      serversDir: join(sb.home, "servers"),
      logsDir: join(sb.home, "logs"),
      // The default sessions: the secret store on the PATH of `vars`, logs in logs/<server>.log.
      vars: sb.env,
    }),
    home: sb.home,
  });
  const token = reachable ? ensureToken(sb.env) : TOKEN;
  gw = new Gateway({
    manager,
    manifest: () => manifest,
    token,
    clientRequestTimeoutMs: 5000,
    processCwd: async () => undefined,
  });
  const port = await gw.listen(0);
  if (reachable) {
    mkdirSync(dirname(paths(sb.env).mcpdPort), { recursive: true });
    writeFileSync(paths(sb.env).mcpdPort, `${port}\n`);
  }
  masterToken = token;
  return port;
}

async function stopGateway(): Promise<void> {
  for (const c of clients) await c.close().catch(() => {});
  clients = [];
  await manager?.stopAll();
  await gw?.close();
  gw = undefined;
  manager = undefined;
}

let masterToken = TOKEN;

async function agent(port: number, profile = "default"): Promise<Client> {
  const client = new Client({ name: "agent", version: "1" }, { capabilities: {} });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/rem`), {
      requestInit: {
        headers: { Authorization: `Bearer ${profileToken(masterToken, profile)}`, "X-Turno-Profile": profile },
      },
    }),
  );
  clients.push(client);
  return client;
}

async function whoami(c: Client): Promise<string> {
  const r = (await c.callTool({ name: "whoami", arguments: {} })) as { content: { text: string }[]; isError?: boolean };
  if (r.isError) throw new Error(r.content[0]?.text);
  return r.content[0]?.text ?? "";
}

beforeEach(() => {
  sb = sandbox();
  keys = fakeSecretStore(sb);
  oauthLog = [];
});

afterEach(async () => {
  await stopGateway();
  await rs?.close();
  await as?.close();
  sb.cleanup();
});

describe('mcp.toml: auth = "oauth"', () => {
  it("proxies the server through mcpd and keeps auth keys out of the agent entry", () => {
    const m = parseManifest(
      `[server.lin]\nurl = "https://mcp.example.com/mcp"\nauth = "oauth"\n[server.lin.oauth]\nscope = "read"\ncallback_port = 33418\n[server.lin.variant.work]\n`,
    );
    const s = m.servers.lin as RemoteServer;
    expect(s.proxy).toBe(true);
    expect(s.oauth).toEqual({ scope: "read", callbackPort: 33418 });
    expect(Object.keys(s.variants)).toEqual(["work"]);
    expect(s.entry).toEqual({ type: "http", url: "https://mcp.example.com/mcp" });
  });

  it("rejects settings that cannot work", () => {
    const bad = (body: string) => () => parseManifest(`[server.lin]\nurl = "https://mcp.example.com/mcp"\n${body}`);
    expect(bad(`auth = "basic"`)).toThrow(/auth must be "oauth"/);
    expect(bad(`[server.lin.oauth]\nscope = "x"`)).toThrow(/needs auth = "oauth"/);
    expect(bad(`auth = "oauth"\nheaders = { Authorization = "keychain:x" }`)).toThrow(/remove headers.Authorization/);
    expect(bad(`auth = "oauth"\n[server.lin.oauth]\nclient = "x"`)).toThrow(/not an OAuth setting/);
    expect(bad(`auth = "oauth"\n[server.lin.oauth]\ncallback_port = 80`)).toThrow(/callback_port/);
    expect(bad(`[server.lin.variant.work]`)).toThrow(/variants only with auth = "oauth"/);
    expect(bad(`auth = "oauth"\n[server.lin.oauth]\nclient_secret = "plain-secret"`)).toThrow(
      /keychain: or env: reference/,
    );
  });

  it("the fake secret store answers as the Secret Service too (Linux CI)", async () => {
    const store = secretStore(sb.env, "linux")!;
    await store.set("turno/oauth/x@default", '{"a":"b c"}');
    expect(await store.get("turno/oauth/x@default")).toBe('{"a":"b c"}');
    expect(keys.services()).toEqual(["turno/oauth/x@default"]);
    expect(await store.remove("turno/oauth/x@default")).toBe(true);
    expect(await store.get("turno/oauth/x@default")).toBeUndefined();
  });
});

describe("turno mcp login", () => {
  it("discovers, registers, runs PKCE on a loopback redirect and stores the tokens in the secret store", async () => {
    await setup();
    const { code, lines } = await cliLogin();
    expect(code).toBe(0);
    const rec = record()!;
    expect(rec.issuer).toBe(as.issuer);
    expect(rec.resource).toBe(rs.url);
    expect(rec.registration).toBe("dynamic");
    expect(rec.tokens?.refresh_token).toBeTruthy();
    // Registration as a native app with a 127.0.0.1 redirect, asking for refresh tokens.
    const reg = as.registrations[0]!;
    expect(reg.application_type).toBe("native");
    expect(reg.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(String((reg.redirect_uris as string[])[0])).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    // PKCE S256, the resource indicator, state, and the challenge scope plus offline_access.
    const q = as.authorizeRequests[0]!;
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("resource")).toBe(rs.url);
    expect(q.get("state")?.length).toBeGreaterThan(20);
    expect(q.get("scope")).toBe("mcp:read offline_access");
    expect(as.tokenRequests[0]!.get("resource")).toBe(rs.url);
    // No token in the output, and nothing about the login on disk outside the store.
    const out = lines.join("\n");
    expect(out).toContain(`as turno/oauth/rem@default`);
    expect(out).not.toContain(rec.tokens!.access_token);
    expect(out).not.toContain(rec.tokens!.refresh_token!);
  });

  it("refuses an authorization server that does not advertise PKCE", async () => {
    await setup({ pkce: false });
    await expect(mcp.run(["login", "rem", "--no-browser"], fakeIo(sb.env))).rejects.toThrow(
      /does not advertise PKCE with S256/,
    );
    expect(keys.services()).toEqual([]);
  });

  it("refuses metadata whose issuer is not the one it was fetched for (RFC 8414)", async () => {
    await setup({ issuerInMetadata: "https://honest.example" });
    await expect(mcp.run(["login", "rem", "--no-browser"], fakeIo(sb.env))).rejects.toThrow(/RFC 8414 section 3.3/);
  });

  it("refuses an authorization response from another issuer (RFC 9207) or with another state", async () => {
    await setup({ iss: "wrong" });
    await expect(cliLogin()).rejects.toThrow(/RFC 9207/);
    as.options.iss = "missing";
    await expect(cliLogin()).rejects.toThrow(/has no iss although/);
    as.options.iss = "right";
    as.options.state = "forged";
    await expect(cliLogin()).rejects.toThrow(/different state/);
    expect(keys.services()).toEqual([]);
  });

  it("checks iss by simple string comparison, and accepts a missing one only when not advertised", () => {
    const meta = { issuer: "https://as.example", authorization_response_iss_parameter_supported: false } as never;
    expect(() => checkIssuerParam(new URLSearchParams(""), "https://as.example", meta)).not.toThrow();
    expect(() => checkIssuerParam(new URLSearchParams("iss=https://AS.example"), "https://as.example", meta)).toThrow(
      /RFC 9207/,
    );
    // The resource listed the issuer with a trailing slash its metadata does not have: iss carries the metadata's.
    const listed = "https://as.example/";
    expect(() => checkIssuerParam(new URLSearchParams("iss=https://as.example"), listed, meta)).not.toThrow();
    expect(() => checkIssuerParam(new URLSearchParams("iss=https://as.example/x"), listed, meta)).toThrow(/RFC 9207/);
  });

  it("takes a resource that names the server, or the origin from the origin's own metadata, not a parent path", async () => {
    as = await fakeAuthServer();
    // Metadata at the server's path-aware URL that names the origin: refused (RFC 9728 section 3.3).
    rs = await fakeResourceServer(as, { origin: true });
    writeToml(`[server.rem]\nurl = ${JSON.stringify(rs.url)}\nauth = "oauth"\n`);
    await expect(cliLogin()).rejects.toThrow(/names the resource http:\/\/127\.0\.0\.1:\d+, not .*\/mcp; refusing it/);
    await rs.close();
    // The same resource at the origin's root well-known URL is the identifier that URL was built from.
    rs = await fakeResourceServer(as, { origin: true, rootMetadata: true });
    writeToml(`[server.rem]\nurl = ${JSON.stringify(rs.url)}\nauth = "oauth"\n`);
    expect((await cliLogin()).code).toBe(0);
    expect(await whoami(await agent(await boot()))).toBe("alice");
  });

  it("asks for a client_id when the server offers no way to register", async () => {
    await setup({ dcr: false });
    await expect(mcp.run(["login", "rem", "--no-browser"], fakeIo(sb.env))).rejects.toThrow(
      /set client_id under \[server.rem.oauth\]/,
    );
  });

  it("uses a pre-registered client on its fixed callback port", async () => {
    as = await fakeAuthServer();
    rs = await fakeResourceServer(as);
    // A port the system reports free, and another one if something takes it before the login listens.
    const { port, client_id } = await withFreePort(async (port) => {
      const reg = await fetch(`${as.issuer}/register`, {
        method: "POST",
        body: JSON.stringify({ redirect_uris: [`http://127.0.0.1:${port}/callback`] }),
      });
      const { client_id } = (await reg.json()) as { client_id: string };
      as.registrations = [];
      writeToml(
        `[server.rem]\nurl = ${JSON.stringify(rs.url)}\nauth = "oauth"\n[server.rem.oauth]\nclient_id = "${client_id}"\ncallback_port = ${port}\n`,
      );
      await cliLogin();
      return { port, client_id };
    });
    expect(as.registrations).toEqual([]);
    expect(record()!.registration).toBe("pre-registered");
    expect(record()!.client).toEqual({ client_id });
    // The browser was sent back to the fixed port, the one the client was registered with.
    expect(as.authorizeRequests.at(-1)!.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/callback`);
  });

  it("finishes with the address pasted from a browser on another machine, and re-prompts on other text", async () => {
    await setup();
    const stdin: Stdin = new PassThrough();
    let pasted = "";
    const { code, lines } = await loginWith(
      [],
      async (url) => {
        pasted = await endsOn(url);
        const at = new URL(pasted);
        // Not an address, an address cut before the answer, another login's port: each gets a reason.
        stdin.write("hello\n");
        stdin.write(`${at.origin}${at.pathname}\n`);
        stdin.write(`http://127.0.0.1:1/callback${at.search}\n`);
        stdin.write(`  ${pasted.replace(/^http:\/\//, "")}\n`);
      },
      stdin,
    );
    expect(code).toBe(0);
    expect(record()!.tokens?.access_token).toBeTruthy();
    const out = lines.join("\n");
    expect(out).toContain("Open it on any machine. If its browser ends on a page that cannot load");
    expect(out.match(/That is not the address this login waits for/g)).toHaveLength(2);
    expect(out).toContain("That address stops before the answer");
    // The code is never repeated, and the callback listener and the stdin reader are both gone.
    expect(out).not.toContain(new URL(pasted).searchParams.get("code")!);
    expect(stdin.isPaused()).toBe(true);
    await expect(fetch(pasted)).rejects.toThrow();
  });

  it("reads a paste in the terminal's raw mode only when stderr is a terminal too, so the echo never reaches a file", async () => {
    // Longer than the 1024-byte line of a terminal's canonical mode on macOS.
    const address = `http://127.0.0.1:1/callback?code=the-code&state=${"s".repeat(1200)}`;
    for (const screen of [false, true]) {
      const input: Stdin = Object.assign(new PassThrough(), { isTTY: true });
      const output = Object.assign(new PassThrough(), { isTTY: screen });
      let echoed = "";
      output.on("data", (d: Buffer) => {
        echoed += String(d);
      });
      let got: string | undefined;
      let interrupted = false;
      const sigterm = process.listenerCount("SIGTERM");
      const stop = readPasted(
        input,
        fakeIo(sb.env),
        (text) => {
          got = text;
          return undefined;
        },
        { output, interrupt: () => (interrupted = true) },
      );
      expect(process.listenerCount("SIGTERM")).toBe(sigterm + (screen ? 1 : 0));
      input.write(`${address}${screen ? "\r" : "\n"}`);
      expect(await waitFor(async () => got, "the pasted line")).toBe(address);
      expect(echoed.includes("the-code")).toBe(screen);
      stop();
      // A raw terminal is restored on SIGTERM too, and the handler goes with the reader.
      expect(process.listenerCount("SIGTERM")).toBe(sigterm);
      if (!screen) continue;
      // Ctrl-C in raw mode is a key: the reader stops and the process still gets SIGINT.
      const again: Stdin = Object.assign(new PassThrough(), { isTTY: true });
      readPasted(again, fakeIo(sb.env), () => undefined, { output, interrupt: () => (interrupted = true) });
      again.write("\x03");
      await waitFor(async () => interrupted || undefined, "the interrupt");
      expect(again.isPaused()).toBe(true);
    }
  });

  it("checks a pasted address as the callback does: another state is refused, access_denied reported", async () => {
    await setup({ state: "forged" });
    const paste = (text: (url: string) => Promise<string>) => {
      const stdin: Stdin = new PassThrough();
      return loginWith([], async (url) => void stdin.write(`${await text(url)}\n`), stdin);
    };
    await expect(paste(endsOn)).rejects.toThrow(/different state/);
    delete as.options.state;
    await expect(
      paste(async (url) => {
        const q = new URL(url).searchParams;
        const to = new URL(q.get("redirect_uri")!);
        to.search = new URLSearchParams({
          error: "access_denied",
          error_description: "the user said no",
          state: q.get("state")!,
          iss: as.issuer,
        }).toString();
        return to.href;
      }),
    ).rejects.toThrow(/answered access_denied: the user said no/);
    expect(keys.services()).toEqual([]);
  });

  it("listens on the --port it is given and registers that redirect URI; refuses a bad or busy port", async () => {
    await setup();
    const port = await withFreePort(async (port) => {
      await cliLogin("--port", String(port));
      return port;
    });
    const redirect = `http://127.0.0.1:${port}/callback`;
    expect(as.registrations[0]!.redirect_uris).toEqual([redirect]);
    expect(as.authorizeRequests[0]!.get("redirect_uri")).toBe(redirect);
    for (const bad of ["80", "70000", "12ab"])
      await expect(mcp.run(["login", "rem", "--port", bad], fakeIo(sb.env))).rejects.toThrow(
        /--port must be a port number from 1024 to 65535/,
      );
    const busy = createServer();
    await new Promise<void>((r) => busy.listen(0, "127.0.0.1", r));
    try {
      const taken = (busy.address() as { port: number }).port;
      await expect(cliLogin("--port", String(taken))).rejects.toThrow(
        new RegExp(`port ${taken} on 127.0.0.1 is already in use.*\\(--port\\)`),
      );
    } finally {
      await new Promise((r) => busy.close(r));
    }
  });

  it("says pasting is off on a terminal where turno may not ask, and still takes the callback", async () => {
    await setup();
    const stdin: Stdin = Object.assign(new PassThrough(), { isTTY: true });
    const { code, lines } = await loginWith([], approve, stdin, { ...sb.env, TURNO_NO_INPUT: "1" });
    expect(code).toBe(0);
    expect(lines.join("\n")).toMatch(
      /Pasting the address here is off \(TURNO_NO_INPUT is set\): finish in a browser that reaches http:\/\/127\.0\.0\.1:(\d+)\/callback on this machine, for example through ssh -L \1:127\.0\.0\.1:\1 while this waits\. Without --port the port is the one an earlier login registered when it is free, else a free one, so it can differ next time; --port <n> keeps it\./,
    );
    expect(record()!.tokens?.access_token).toBeTruthy();
  });

  it("reads stdin only for a printed link, and a stdin that ends leaves the callback working", async () => {
    await setup();
    // The browser opens here: a script's input (a loop over servers) stays unread.
    const queued: Stdin = new PassThrough();
    queued.write("next-server\n");
    const io = fakeIo({ ...sb.env, DISPLAY: ":0" });
    expect(await login(["rem"], io, { stdin: queued, open: (url) => approve(url) })).toBe(0);
    expect(String(queued.read())).toBe("next-server\n");
    expect(io.lines.join("\n")).not.toContain("paste it here");
    // A printed link with stdin already at its end (</dev/null): the callback completes the login.
    const ended: Stdin = new PassThrough();
    ended.end();
    expect((await loginWith([], approve, ended)).code).toBe(0);
  });

  it("plans with --dry-run without a browser or a write", async () => {
    await setup();
    const io = fakeIo(sb.env);
    expect(await mcp.run(["login", "rem", "--dry-run"], io)).toBe(0);
    expect(io.lines.join("\n")).toMatch(
      /would log in to rem .*\n {2}client: dynamic client registration\n {2}scope: mcp:read offline_access/,
    );
    expect(as.registrations).toEqual([]);
    expect(keys.services()).toEqual([]);
  });
});

describe("mcpd as the OAuth client", () => {
  it("serves every profile through one login, with the server's own token", async () => {
    await setup();
    await cliLogin();
    const port = await boot();
    expect(await whoami(await agent(port, "default"))).toBe("alice");
    expect(await whoami(await agent(port, "work"))).toBe("alice");
    const at = record()!.tokens!.access_token;
    expect(rs.seen.filter((h) => h).every((h) => h === `Bearer ${at}`)).toBe(true);
    expect(rs.seen.some((h) => h.includes(profileToken(TOKEN, "work")))).toBe(false);
  });

  it("keeps one login per variant: a profile with a variant has its own account", async () => {
    await setup({}, `[server.rem.variant.work]\n`);
    await cliLogin();
    as.account = "bob";
    await cliLogin("--profile", "work");
    expect(keys.services().sort()).toEqual(["turno/oauth/rem@default", "turno/oauth/rem@work"]);
    const port = await boot();
    expect(await whoami(await agent(port, "personal"))).toBe("alice");
    expect(await whoami(await agent(port, "work"))).toBe("bob");
  });

  it("answers with the login command when there is no login, and works right after it", async () => {
    await setup();
    const port = await boot();
    const a = await agent(port).catch((e: Error) => e);
    expect(String(a)).toMatch(/rem needs a login \(not logged in\): run turno mcp login rem/);
    await cliLogin();
    expect(await whoami(await agent(port))).toBe("alice");
  });

  it("refreshes on 401, rotates the refresh token and writes it to the store before using it", async () => {
    await setup();
    await cliLogin();
    const before = record()!.tokens!;
    const port = await boot();
    const a = await agent(port);
    expect(await whoami(a)).toBe("alice");
    as.expireAccessTokens();
    expect(await whoami(a)).toBe("alice");
    expect(as.refreshes).toBe(1);
    const after = record()!.tokens!;
    expect(after.refresh_token).not.toBe(before.refresh_token);
    expect(as.refreshValid(before.refresh_token!)).toBe(false);
    expect(as.refreshValid(after.refresh_token!)).toBe(true);
    // A restarted mcpd starts from the store and refreshes with the rotated token.
    as.expireAccessTokens();
    const port2 = await boot();
    expect(await whoami(await agent(port2))).toBe("alice");
    expect(as.refreshes).toBe(2);
  });

  it("refreshes an access token that expired by the clock, once for concurrent callers", async () => {
    await setup();
    await cliLogin();
    let now = Date.now();
    const s = new OAuthSession("rem", "default", sessionOpts({ now: () => now }));
    const first = await s.accessToken(server());
    now += 2 * 3600 * 1000;
    const [x, y] = await Promise.all([s.accessToken(server()), s.accessToken(server())]);
    expect(x).toBe(y);
    expect(x).not.toBe(first);
    expect(as.refreshes).toBe(1);
  });

  it("asks for a new login when the refresh token was revoked, and says so in mcp list", async () => {
    await setup();
    await cliLogin();
    const port = await boot();
    const a = await agent(port);
    expect(await whoami(a)).toBe("alice");
    as.revokeRefreshTokens();
    as.expireAccessTokens();
    await expect(whoami(a)).rejects.toThrow(
      /rem needs a login \(the authorization server rejected the refresh token.*\): run turno mcp login rem/,
    );
    expect(record()!.tokens).toBeUndefined();
    expect(record()!.client.client_id).toBeTruthy();
    const io = fakeIo(sb.env);
    await mcp.run(["list"], io);
    expect(io.lines.join("\n")).toMatch(/rem +remote +via mcpd .* oauth .*login: login required: turno mcp login rem/);
    const doc = fakeIo(sb.env);
    expect(await mcp.run(["doctor"], doc)).toBe(1);
    expect(doc.lines.join("\n")).toContain("rem: login required: turno mcp login rem");
    // The same registration is reused, and the running mcpd picks the new login up.
    await cliLogin();
    expect(as.registrations).toHaveLength(1);
    expect(await whoami(a)).toBe("alice");
  });

  it("keeps a rotated refresh token in memory when the store refuses it, and saves it later", async () => {
    await setup();
    await cliLogin();
    const stale = record()!.tokens!.refresh_token!;
    const port = await boot();
    const a = await agent(port);
    expect(await whoami(a)).toBe("alice");
    keys.failWrites(true);
    as.expireAccessTokens();
    expect(await whoami(a)).toBe("alice");
    expect(record()!.tokens!.refresh_token).toBe(stale);
    expect(as.refreshValid(stale)).toBe(false);
    // Still refused: the next refresh uses the rotated token from memory, not the spent one.
    as.expireAccessTokens();
    expect(await whoami(a)).toBe("alice");
    expect(as.refreshes).toBe(2);
    keys.failWrites(false);
    as.expireAccessTokens();
    expect(await whoami(a)).toBe("alice");
    const saved = record()!.tokens!;
    expect(as.refreshValid(saved.refresh_token!)).toBe(true);
    // Nothing was lost: a restarted mcpd refreshes with what the store holds now.
    as.expireAccessTokens();
    const port2 = await boot();
    expect(await whoami(await agent(port2))).toBe("alice");
    const log = readFileSync(join(sb.home, "logs", "rem.log"), "utf8");
    expect(log).toContain("could not save the rotated OAuth tokens");
    expect(log).toContain("saved the rotated OAuth tokens that were waiting in memory");
    for (const t of [stale, saved.refresh_token!, saved.access_token]) expect(log).not.toContain(t);
  });

  it("saves tokens still waiting in memory when mcpd stops, and logs when it cannot", async () => {
    await setup();
    await cliLogin();
    const port = await boot();
    const a = await agent(port);
    expect(await whoami(a)).toBe("alice");
    keys.failWrites(true);
    as.expireAccessTokens();
    expect(await whoami(a)).toBe("alice");
    const spent = record()!.tokens!.refresh_token!;
    expect(as.refreshValid(spent)).toBe(false);
    // The store accepts writes again, but no call came to retry: the shutdown flush saves them.
    keys.failWrites(false);
    expect(await manager!.flushLogins()).toEqual([]);
    const saved = record()!.tokens!.refresh_token!;
    expect(as.refreshValid(saved)).toBe(true);
    // Still refused at shutdown: the tokens are lost, and the server log says so.
    keys.failWrites(true);
    as.expireAccessTokens();
    expect(await whoami(a)).toBe("alice");
    expect(await manager!.flushLogins()).toEqual([{ label: "rem", loginNeeded: true }]);
    expect(readFileSync(join(sb.home, "logs", "rem.log"), "utf8")).toContain(
      "mcpd stopped before the secret store accepted the rotated OAuth tokens",
    );
  });

  it("says at shutdown when lost tokens need no new login, and still says it past the time limit", async () => {
    await setup({ rotate: false });
    await cliLogin();
    const a = await agent(await boot());
    expect(await whoami(a)).toBe("alice");
    keys.failWrites(true);
    as.expireAccessTokens();
    expect(await whoami(a)).toBe("alice");
    const lines: string[] = [];
    await flushBeforeExit(manager!, (l) => lines.push(l));
    expect(lines).toEqual([
      "OAuth tokens not saved for: rem; the refresh token in the secret store still works, so no new login is needed",
    ]);
    expect(readFileSync(join(sb.home, "logs", "rem.log"), "utf8")).toContain("so no new login is needed");
    const stuck = { flushLogins: () => new Promise<never>(() => {}), unsavedLogins: () => manager!.unsavedLogins() };
    lines.length = 0;
    await flushBeforeExit(stuck, (l) => lines.push(l), 50);
    expect(lines).toEqual([
      "OAuth tokens not saved (the secret store did not answer within 50 ms) for: rem; the refresh token in the secret store still works, so no new login is needed",
    ]);
  });

  it("keeps a newer login when a refresh that started from the previous one finishes after it", async () => {
    await setup();
    await cliLogin();
    const s = new OAuthSession("rem", "default", sessionOpts());
    const first = await s.accessToken(server());
    const hold = as.holdRefreshes();
    const refreshing = s.afterUnauthorized(server(), first);
    await hold.reached;
    as.account = "carol";
    await cliLogin();
    const newer = record()!.tokens!;
    // The server still takes the previous login's refresh token; its answer must not replace the login.
    hold.release();
    expect(await refreshing).toBe(newer.access_token);
    expect(as.refreshes).toBe(1);
    expect(record()!.tokens).toEqual(newer);
    expect(oauthLog.join("\n")).toContain("a new login changed the OAuth login while it was being refreshed");
  });

  it("does not write a login back that a logout removed while its refresh was refused", async () => {
    await setup();
    await cliLogin();
    const s = new OAuthSession("rem", "default", sessionOpts());
    const first = await s.accessToken(server());
    const hold = as.holdRefreshes();
    const refreshing = s.afterUnauthorized(server(), first).catch((e: Error) => e);
    await hold.reached;
    // A logout from another process (or turno 0.6): revoke at the server, then remove the item.
    as.revokeRefreshTokens();
    await secretStore(sb.env)!.remove(oauthService("rem", "default"));
    hold.release();
    expect(String(await refreshing)).toMatch(/rem needs a login \(not logged in\)/);
    expect(keys.services()).toEqual([]);
  });

  it("revokes what a refresh got after a logout removed the item", async () => {
    await setup();
    await cliLogin();
    const s = new OAuthSession("rem", "default", sessionOpts());
    const first = await s.accessToken(server());
    const hold = as.holdRefreshes();
    const refreshing = s.afterUnauthorized(server(), first).catch((e: Error) => e);
    await hold.reached;
    // A logout that gave up waiting for mcpd removes the item while the refresh is on the wire.
    await secretStore(sb.env)!.remove(oauthService("rem", "default"));
    hold.release();
    expect(String(await refreshing)).toMatch(/rem needs a login \(not logged in\)/);
    await waitFor(() => oauthLog.some((l) => l.includes("revoked the OAuth token the dropped refresh got")), "it");
    expect(as.revoked).toHaveLength(1);
    expect(as.refreshValid(as.revoked[0]!)).toBe(false);
    expect(keys.services()).toEqual([]);
  });

  it("lets a logout mark lapse when the logout never removed the item", async () => {
    await setup();
    await cliLogin();
    let now = Date.now();
    const s = new OAuthSession("rem", "default", sessionOpts({ now: () => now }));
    const token = await s.accessToken(server());
    // mcpd answered the logout, then the command failed before it removed the item.
    await s.logout(undefined);
    await expect(s.accessToken(server())).rejects.toThrow(/not logged in/);
    now += 61_000;
    expect(await s.accessToken(server())).toBe(token);
  });

  it("does not let a logout queued behind a refresh mark a login made after it arrived", async () => {
    await setup();
    await cliLogin();
    const s = new OAuthSession("rem", "default", sessionOpts());
    const first = await s.accessToken(server());
    const hold = as.holdRefreshes();
    const refreshing = s.afterUnauthorized(server(), first);
    await hold.reached;
    // The logout's request arrives and waits behind the refresh; its command gives up and logs in again.
    const out = s.logout(undefined);
    as.account = "carol";
    await cliLogin();
    s.forget();
    const newer = record()!.tokens!;
    hold.release();
    await refreshing;
    await out;
    expect(await s.accessToken(server())).toBe(newer.access_token);
  });

  it("a running mcpd takes a new login at once", async () => {
    await setup();
    await cliLogin();
    const a = await agent(await boot(true));
    expect(await whoami(a)).toBe("alice");
    as.account = "carol";
    const { lines } = await cliLogin();
    expect(lines).toContain("mcpd uses the new login from the next call.");
    expect(await whoami(a)).toBe("carol");
  });

  it("lets a new login win over tokens still waiting to be saved", async () => {
    await setup();
    await cliLogin();
    const s = new OAuthSession("rem", "default", sessionOpts({ recheckMs: 0 }));
    const first = await s.accessToken(server());
    keys.failWrites(true);
    await s.afterUnauthorized(server(), first);
    expect(s.pendingWrite).toBe(true);
    keys.failWrites(false);
    as.account = "carol";
    await cliLogin();
    const fresh = record()!.tokens!.access_token;
    expect(await s.accessToken(server())).toBe(fresh);
    expect(s.pendingWrite).toBe(false);
    expect(oauthLog.join("\n")).toContain("a new login or logout replaced the OAuth tokens");
  });
});

describe("turno mcp logout and status", () => {
  it("lists the login, then revokes the token and removes the item", async () => {
    await setup();
    await cliLogin();
    const list = fakeIo(sb.env);
    await mcp.run(["list", "--json"], list);
    expect(JSON.parse(list.lines.join("\n"))[0]).toMatchObject({
      name: "rem",
      auth: "oauth",
      logins: { default: "logged in" },
    });
    const refresh = record()!.tokens!.refresh_token!;
    const io = fakeIo(sb.env);
    expect(await mcp.run(["logout", "rem"], io)).toBe(0);
    expect(io.lines.join("\n")).toContain(`removed turno/oauth/rem@default from the`);
    expect(io.lines.join("\n")).toContain(`revoked it at ${as.issuer}`);
    expect(as.revoked).toEqual([refresh]);
    expect(keys.services()).toEqual([]);
    const after = fakeIo(sb.env);
    await mcp.run(["list"], after);
    expect(after.lines.join("\n")).toContain("login: not logged in: turno mcp login rem");
  });

  it("tells a running mcpd, which stops using the old token at once", async () => {
    await setup();
    await cliLogin();
    const port = await boot(true);
    const a = await agent(port);
    expect(await whoami(a)).toBe("alice");
    const io = fakeIo(sb.env);
    // Not revoked, so the old token still works at the server: only mcpd's memory could use it.
    expect(await mcp.run(["logout", "rem", "--no-revoke"], io)).toBe(0);
    expect(io.lines.join("\n")).toContain("mcpd stopped using the old token.");
    await expect(whoami(a)).rejects.toThrow(/rem needs a login \(not logged in\): run turno mcp login rem/);
    // A new login works on the same session.
    await cliLogin();
    expect(await whoami(a)).toBe("alice");
  });

  it("asks mcpd first, so a refresh in flight finishes into the store and its tokens are revoked", async () => {
    await setup();
    await cliLogin();
    const spent = record()!.tokens!.refresh_token!;
    const a = await agent(await boot(true));
    expect(await whoami(a)).toBe("alice");
    const asked = vi.spyOn(manager!, "logoutLogin");
    const hold = as.holdRefreshes();
    as.expireAccessTokens();
    const call = whoami(a).catch((e: Error) => e);
    await hold.reached;
    const io = fakeIo(sb.env);
    const out = mcp.run(["logout", "rem"], io);
    await waitFor(() => asked.mock.calls.length > 0, "the logout to reach mcpd");
    hold.release();
    expect(await out).toBe(0);
    await call;
    // The token revoked is the one the refresh rotated to, which logout read after mcpd answered.
    expect(as.revoked).toHaveLength(1);
    expect(as.revoked[0]).not.toBe(spent);
    expect(as.refreshValid(as.revoked[0]!)).toBe(false);
    expect(keys.services()).toEqual([]);
    await expect(whoami(a)).rejects.toThrow(/rem needs a login \(not logged in\)/);
  });

  it("has mcpd revoke the tokens it holds that the store refused", async () => {
    await setup();
    await cliLogin();
    const stored = record()!.tokens!.refresh_token!;
    const a = await agent(await boot(true));
    expect(await whoami(a)).toBe("alice");
    keys.failWrites(true);
    as.expireAccessTokens();
    expect(await whoami(a)).toBe("alice");
    const io = fakeIo(sb.env);
    expect(await mcp.run(["logout", "rem"], io)).toBe(0);
    expect(io.lines.join("\n")).toContain(
      "mcpd stopped using the old token; revoked 1 token it held that the secret store did not have.",
    );
    const held = as.revoked.find((t) => t !== stored);
    expect(as.revoked).toContain(stored);
    expect(held && as.refreshValid(held)).toBe(false);
    expect(keys.services()).toEqual([]);
  });

  it("tells an mcpd that does not answer in time apart from one that is not running", async () => {
    await setup();
    await cliLogin();
    await boot(true);
    // mcpd answers only when the test says so; the logout gives up after 200 ms.
    let answer!: () => void;
    const late = new Promise<{ revoked: number; failed: string[] }>((r) => {
      answer = () => r({ revoked: 0, failed: [] });
    });
    vi.spyOn(manager!, "logoutLogin").mockImplementation(() => late);
    const io = fakeIo(sb.env);
    expect(await logout(["rem"], io, { mcpdTimeoutMs: 200 })).toBe(0);
    answer();
    expect(io.lines.join("\n")).toContain(
      "mcpd did not answer within 200 ms; it stops using the old token within a minute (now: turno mcp daemon restart).",
    );
    expect(io.lines.join("\n")).not.toContain("mcpd is not running");
    expect(keys.services()).toEqual([]);
  });

  it("logs out of a login whose Keychain items cannot be read back", async () => {
    writeToml(`[server.rem]\nurl = "https://mcp.example.com/mcp"\nauth = "oauth"\n`);
    // The head of a value kept in parts, whose parts are gone.
    keys.write(oauthService("rem", "default"), `turno-parts:1:0123456789ab:2:${"0".repeat(64)}`);
    const io = fakeIo(sb.env);
    expect(await logout(["rem"], io, { mcpdTimeoutMs: 200 })).toBe(0);
    expect(io.lines.join("\n")).toContain("Logged out of rem");
    expect(keys.services()).toEqual([]);
  });

  it("says so when no mcpd is running", async () => {
    await setup();
    await cliLogin();
    const io = fakeIo(sb.env);
    expect(await mcp.run(["logout", "rem"], io)).toBe(0);
    expect(io.lines.join("\n")).toContain("mcpd is not running; it reads the secret store when it starts.");
  });

  it('refuses servers without auth = "oauth" and profiles the server does not serve', async () => {
    writeToml(
      `[server.plain]\nurl = "https://mcp.example.com/mcp"\n[server.lin]\nurl = "https://mcp.example.com/x"\nauth = "oauth"\nprofiles = ["work"]\n`,
    );
    await expect(mcp.run(["login", "plain"], fakeIo(sb.env))).rejects.toThrow(
      /not a remote server with auth = "oauth"/,
    );
    await expect(mcp.run(["login", "lin", "--profile", "home"], fakeIo(sb.env))).rejects.toThrow(
      /not served to profile home/,
    );
  });
});
