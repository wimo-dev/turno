import { type IncomingMessage, type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  type WebAuthnCredential,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addIdentity } from "../src/identities.js";
import { chromeEnv } from "../src/settings.js";
import { type PasskeyCredential, readCredential, vaultAdd, vaultAddPasskey } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `browser_login` with a passkey from the vault, end to end on a real headless Google Chrome,
 * against a relying party on this machine (SimpleWebAuthn, with the RP ID `localhost`, which
 * Chrome treats as a secure context over http).
 *
 * The setup registers two passkeys the way a person's Chrome would, in a Chrome of its own with a
 * virtual authenticator: alice's is discoverable, bob's is not. They go into the vault (a fake
 * secret store on the sandbox PATH), that Chrome closes, and the server starts the identity's own
 * Chrome with the live view on, so the person path (`passkey.ts`) is there to compare with. Values
 * are compared, never printed.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

const RP_ID = "localhost";

/** A sign-in page: `opts` builds the request (a user name for one that is not discoverable). */
const CLIENT = `
<p id="status">waiting</p>
<script>
  const status = (t) => (document.getElementById("status").textContent = t);
  async function finish(credential) {
    const res = await fetch("/auth-verify", { method: "POST", body: JSON.stringify(credential.toJSON()) });
    status(await res.text());
  }
  async function signIn(extra, user) {
    const json = await (await fetch("/auth-options?user=" + encodeURIComponent(user || ""))).json();
    try {
      const options = PublicKeyCredential.parseRequestOptionsFromJSON(json);
      await finish(await navigator.credentials.get({ publicKey: options, ...extra }));
    } catch (e) { status("failed: " + e.name); }
  }
</script>`;

const PAGES: Record<string, (q: URLSearchParams, other: string) => string> = {
  // Discoverable, modal: the button asks with no allowCredentials.
  "/signin": () => `<title>Sign in</title>${CLIENT}<button onclick="signIn({})">Sign in with a passkey</button>`,
  "/settings": () => `<title>Settings</title>${CLIENT}
    <button onclick="signIn({})">Confirm with passkey</button>
    <button onclick="request()">Confirm now</button>
    <button onclick="setTimeout(request, 1500)">Confirm later</button>
    <button onclick="document.title = 'clicked'">Plain click</button>
    <script>async function request() {
      try { await navigator.credentials.get({publicKey: {challenge: new Uint8Array(32), rpId: "localhost", timeout: 3000}}); status("success"); }
      catch (e) { status("failed: " + e.name); }
    }</script>`,
  // Passkey autofill: the page asks on load with conditional mediation.
  "/autofill": () =>
    `<title>Sign in</title>${CLIENT}<input aria-label="Email" autocomplete="username webauthn"><script>signIn({ mediation: "conditional" })</script>`,
  // Not discoverable: the user name first, then the button asks for that user's passkeys.
  "/nd": () =>
    `<title>Sign in</title>${CLIENT}<input id="email" aria-label="Email" autocomplete="username"><button onclick="signIn({}, document.getElementById('email').value)">Sign in with a passkey</button>`,
  // The ceremony in a cross-origin iframe (127.0.0.1 embeds localhost).
  "/embed": (q) =>
    `<title>Embedded</title><iframe allow="publickey-credentials-get *" src="${q.get("src")}" width="600" height="200"></iframe>`,
  // A passkey button that takes the tab to another origin, which asks a moment after it loads.
  "/leave": (_q, other) =>
    `<title>Sign in</title><button onclick="location.href='${other}/signin?auto'">Sign in with a passkey</button>`,
  // A security page: its button registers a passkey for carol, offering the RP's default
  // algorithms, or RS256 only with `?alg=rs`.
  "/add": (q) => `<title>Security</title><p id="status">new</p><button onclick="add()">Add a passkey</button><script>
    async function add() {
      const json = await (await fetch("/reg-options?name=carol&rk=1&alg=${q.get("alg") ?? "default"}")).json();
      try {
        const credential = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(json) });
        const res = await fetch("/reg-verify?name=carol", { method: "POST", body: JSON.stringify(credential.toJSON()) });
        document.getElementById("status").textContent = await res.text();
      } catch (e) { document.getElementById("status").textContent = "failed: " + e.name; }
    }
  </script>`,
  "/register": (q) => `<title>Register</title><p id="status">new</p><script>
    (async () => {
      const json = await (await fetch("/reg-options?${q.toString()}")).json();
      const credential = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(json) });
      const res = await fetch("/reg-verify?${q.toString()}", { method: "POST", body: JSON.stringify(credential.toJSON()) });
      document.getElementById("status").textContent = await res.text();
    })();
  </script>`,
};

/**
 * A script that holds the page's main thread `busy` ms on the `busyAt`-th read of its
 * `CredentialsContainer`, as a passkey watch wraps it: the host's own watch reads it first on a
 * sign-in page, the sign-in's or registration's watch next.
 */
const busyPage = (q: URLSearchParams) => `<script>
  const real = window.CredentialsContainer;
  let reads = 0;
  Object.defineProperty(window, "CredentialsContainer", { configurable: true, get() {
    if (++reads === ${Number(q.get("busyAt") ?? 1)}) { const t = Date.now(); while (Date.now() - t < ${Number(q.get("busy"))}); }
    return real;
  } });
</script>`;

/** The relying party: its users' credentials, shared by every origin it serves. */
interface Rp {
  credentials: Map<string, { user: string; credential: WebAuthnCredential }>;
  servers: Server[];
  /** http://localhost:<port> of the site, of another origin, and the embedding page's origin. */
  site: string;
  other: string;
  embed: string;
}

async function body(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}

async function relyingParty(): Promise<Rp> {
  const rp = { credentials: new Map(), servers: [] } as unknown as Rp;
  let challenge = "";
  const ports: number[] = [];
  const origins = () => ports.map((p) => `http://localhost:${p}`);
  const handler = async (req: IncomingMessage, res: import("node:http").ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    try {
      if (url.pathname === "/reg-options") {
        const options = await generateRegistrationOptions({
          rpName: "Local",
          rpID: RP_ID,
          userName: url.searchParams.get("name") ?? "",
          attestationType: "none",
          // ES256 only: Chrome's virtual authenticator otherwise picks ML-DSA-44, which the vault
          // refuses. `alg=default` keeps the library's list, as a real site would.
          ...(url.searchParams.get("alg") === "default"
            ? {}
            : { supportedAlgorithmIDs: url.searchParams.get("alg") === "rs" ? [-257] : [-7] }),
          authenticatorSelection: {
            residentKey: url.searchParams.get("rk") === "1" ? "required" : "discouraged",
            userVerification: "preferred",
          },
        });
        challenge = options.challenge;
        res.end(JSON.stringify(options));
      } else if (url.pathname === "/reg-verify") {
        const v = await verifyRegistrationResponse({
          response: JSON.parse(await body(req)),
          expectedChallenge: challenge,
          expectedOrigin: origins(),
          expectedRPID: RP_ID,
          requireUserVerification: false,
        });
        if (!v.verified || !v.registrationInfo) throw new Error("not verified");
        const credential = v.registrationInfo.credential;
        rp.credentials.set(credential.id, { user: url.searchParams.get("name") ?? "", credential });
        res.end("registered");
      } else if (url.pathname === "/auth-options") {
        const user = url.searchParams.get("user");
        const allow = [...rp.credentials.values()].filter((c) => user && c.user === user);
        const options = await generateAuthenticationOptions({
          rpID: RP_ID,
          userVerification: "preferred",
          ...(user ? { allowCredentials: allow.map((c) => ({ id: c.credential.id })) } : {}),
        });
        challenge = options.challenge;
        res.end(JSON.stringify(options));
      } else if (url.pathname === "/auth-verify") {
        const response = JSON.parse(await body(req));
        const known = rp.credentials.get(response.id);
        if (!known) throw new Error("unknown credential");
        const v = await verifyAuthenticationResponse({
          response,
          expectedChallenge: challenge,
          expectedOrigin: origins(),
          expectedTopOrigin: [...origins(), rp.embed],
          expectedRPID: RP_ID,
          credential: known.credential,
          requireUserVerification: false,
        });
        if (!v.verified) throw new Error("not verified");
        known.credential.counter = v.authenticationInfo.newCounter;
        res.end(`signed in as ${known.user} (count ${known.credential.counter})`);
      } else {
        const page = PAGES[url.pathname];
        res.setHeader("content-type", "text/html; charset=utf-8");
        let html = page ? page(url.searchParams, rp.other) : "<title>404</title>";
        if (url.pathname === "/signin" && url.searchParams.has("auto"))
          html += "<script>setTimeout(() => signIn({}), 1500)</script>";
        if (url.searchParams.has("busy")) html += busyPage(url.searchParams);
        res.end(`<!doctype html>${html}`);
      }
    } catch (error) {
      res.statusCode = 400;
      res.end(`error: ${(error as Error).message}`);
    }
  };
  for (let i = 0; i < 2; i++) {
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    rp.servers.push(server);
    ports.push((server.address() as { port: number }).port);
  }
  rp.site = `http://localhost:${ports[0]}`;
  rp.other = `http://localhost:${ports[1]}`;
  rp.embed = `http://127.0.0.1:${ports[0]}`;
  return rp;
}

/** Registers a passkey in a Chrome of the test's own, as a person's browser would, and returns it as the vault keeps it. */
async function register(rp: Rp, sb: Sandbox): Promise<PasskeyCredential[]> {
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    chromiumSandbox: true,
    env: chromeEnv(sb.env),
  });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(`${rp.site}/signin`);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable", { enableUI: false });
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        ctap2Version: "ctap2_1",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    for (const [name, rk] of [
      ["alice", "1"],
      ["bob", "0"],
    ] as const) {
      await page.goto(`${rp.site}/register?name=${name}&rk=${rk}`);
      await page.waitForFunction(() => document.getElementById("status")?.textContent !== "new");
      expect(await page.textContent("#status")).toBe("registered");
    }
    const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
    return credentials.map((c) => ({
      credentialId: c.credentialId,
      rpId: c.rpId!,
      privateKey: c.privateKey,
      ...(c.userHandle ? { userHandle: c.userHandle } : {}),
      discoverable: c.isResidentCredential,
      signCount: c.signCount,
      userName: c.isResidentCredential ? "alice" : "bob",
      backup: { eligible: false, state: false },
      origin: "registered" as const,
      label: `turno ${c.isResidentCredential ? "alice" : "bob"}`,
      created: new Date().toISOString(),
    }));
  } finally {
    await browser.close();
  }
}

let sb: Sandbox;
let rp: Rp;
let keys: PasskeyCredential[];
let transport: StdioClientTransport | undefined;
let client: Client;

function textOf(res: unknown): string {
  return ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; error: boolean }> {
  const res = await client.callTool({ name, arguments: args });
  const text = textOf(res);
  // No private key, in any form a result could carry it, in any result of the server.
  const leaks = keys.filter((k) =>
    [k.privateKey, encodeURIComponent(k.privateKey), k.privateKey.replace(/\+/g, "-").replace(/\//g, "_")].some((v) =>
      text.includes(v.replace(/=+$/, "")),
    ),
  );
  expect(leaks.length, "a passkey's private key in a tool result").toBe(0);
  return { text, error: Boolean(res.isError) };
}

/** The `turno.passkey` value of a JSON result. */
function passkeyOf(text: string): unknown {
  return (JSON.parse(text.slice(0, text.indexOf("\n}") + 2)) as { turno?: { passkey?: unknown } }).turno?.passkey;
}

/** The ref of the element a snapshot names `label`. */
async function refOf(label: string): Promise<string> {
  const { text } = await call("browser_snapshot");
  const ref = new RegExp(`"${label}"[^\\n]*\\[ref=([a-z0-9]+)\\]`).exec(text)?.[1];
  expect(ref, text).toBeDefined();
  return ref!;
}

async function statusSoon(want: RegExp, ms = 10_000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const { text } = await call("browser_snapshot");
    if (want.test(text) || Date.now() > end) return text;
    await new Promise((r) => setTimeout(r, 250));
  }
}

const stored = async (user: string) =>
  (await readCredential("pk", "local", { env: sb.env })).passkeys!.find((p) => p.userName === user)!;

describe.skipIf(reason !== undefined)(
  reason ? `browser_login with a stored passkey (skipped: ${reason})` : "browser_login with a stored passkey",
  () => {
    beforeAll(async () => {
      sb = sandbox();
      fakeSecretStore(sb);
      rp = await relyingParty();
      keys = await register(rp, sb);
      expect(keys.map((k) => [k.userName, k.discoverable, k.rpId])).toEqual(
        expect.arrayContaining([
          ["alice", true, RP_ID],
          ["bob", false, RP_ID],
        ]),
      );
      addIdentity("pk", sb.env);
      for (const key of keys)
        await vaultAddPasskey("pk", "local", key, { env: sb.env, urls: [`${rp.site}/`, `${rp.embed}/`] });
      // A site whose passkey is for another relying party than the page the tab shows.
      await vaultAddPasskey(
        "pk",
        "multi",
        { ...keys[0]!, rpId: "example.com", label: "turno elsewhere" },
        { env: sb.env, urls: [`${rp.site}/`, "https://login.example.com/"] },
      );
      // A site the agent adds a passkey to (it signed in with the password before).
      await vaultAdd("pk", "reg", { urls: [`${rp.site}/`], username: "carol", password: "pw" }, { env: sb.env });
      transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "--identity", "pk", "--headless", "--live"],
        env: sb.env as Record<string, string>,
        cwd: sb.home,
        stderr: "pipe",
      });
      client = new Client({ name: "vault-passkey", version: "0.0.0" });
      await client.connect(transport);
    }, 120_000);

    afterAll(async () => {
      await transport?.close().catch(() => {});
      for (const s of rp?.servers ?? []) await new Promise<void>((r) => s.close(() => r()));
      if (sb) {
        await stopSandboxProcesses(sb.home);
        sb.cleanup();
      }
    });

    it("hints immediately without using the stored passkey", async () => {
      const before = (await stored("alice")).signCount;
      await call("browser_navigate", { url: `${rp.site}/settings` });
      const ref = await refOf("Confirm now");
      const clicked = await call("browser_click", { element: "Confirm now", target: ref });
      expect(clicked.text).toContain("this page asks for a passkey: call browser_login with method passkey");
      expect(await statusSoon(/failed:/)).toMatch(/failed:/);
      expect((await stored("alice")).signCount).toBe(before);
    }, 90_000);

    it("reports a delayed request in the next result without using the stored passkey", async () => {
      const before = (await stored("alice")).signCount;
      await call("browser_navigate", { url: `${rp.site}/settings` });
      const ref = await refOf("Confirm later");
      const clicked = await call("browser_click", { element: "Confirm later", target: ref });
      expect(clicked.text).not.toContain("this page asks for a passkey: call browser_login with method passkey");
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const next = await call("browser_snapshot");
      expect(next.text).toContain("this page asks for a passkey: call browser_login with method passkey");
      expect(next.text).toContain("failed:");
      expect((await stored("alice")).signCount).toBe(before);
    }, 90_000);

    it("drops a delayed hint when the tab leaves the site", async () => {
      await call("browser_navigate", { url: `${rp.site}/settings` });
      const ref = await refOf("Confirm later");
      await call("browser_click", { element: "Confirm later", target: ref });
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const next = await call("browser_navigate", { url: `${rp.other}/signin` });
      expect(next.text).not.toContain("this page asks for a passkey: call browser_login with method passkey");
      const back = await call("browser_navigate", { url: `${rp.site}/settings` });
      expect(back.text).not.toContain("this page asks for a passkey: call browser_login with method passkey");
    }, 90_000);

    it("measures plain clicks on a vault site", async () => {
      await call("browser_navigate", { url: `${rp.site}/settings` });
      const ref = await refOf("Plain click");
      const timings: number[] = [];
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        const result = await call("browser_click", { element: "Plain click", target: ref });
        expect(result.error, result.text).toBe(false);
        timings.push(performance.now() - start);
      }
      timings.sort((a, b) => a - b);
      process.stdout.write(`plain click median: ${((timings[9]! + timings[10]!) / 2).toFixed(1)} ms\n`);
    }, 90_000);

    it("allows login immediately after a plain click", async () => {
      await call("browser_navigate", { url: `${rp.site}/settings` });
      const plain = await refOf("Plain click");
      await call("browser_click", { element: "Plain click", target: plain });
      const ref = await refOf("Confirm with passkey");
      const login = await call("browser_login", { site: "local", method: "passkey", ref, _meta: { json: true } });
      expect(login.error, login.text).toBe(false);
      expect(passkeyOf(login.text)).toBe("used");
    }, 90_000);

    it("answers a passkey request on a settings page", async () => {
      const before = (await stored("alice")).signCount;
      await call("browser_navigate", { url: `${rp.site}/settings` });
      const ref = await refOf("Confirm with passkey");
      const login = await call("browser_login", { site: "local", method: "passkey", ref, _meta: { json: true } });
      expect(login.error, login.text).toBe(false);
      expect(passkeyOf(login.text)).toBe("used");
      expect(await statusSoon(/signed in as alice/)).toMatch(/signed in as alice/);
      expect((await stored("alice")).signCount).toBeGreaterThan(before);
    }, 90_000);

    it("signs in by ref with a discoverable passkey, stores the higher sign count, and leaves no authenticator behind", async () => {
      const before = (await stored("alice")).signCount;
      await call("browser_navigate", { url: `${rp.site}/signin` });
      const ref = await refOf("Sign in with a passkey");
      const login = await call("browser_login", { site: "local", ref, _meta: { json: true } });
      expect(login.error, login.text).toBe(false);
      expect(passkeyOf(login.text)).toBe("used");
      expect(await statusSoon(/signed in as alice/)).toMatch(/signed in as alice \(count \d+\)/);
      expect((await stored("alice")).signCount).toBeGreaterThan(before);
      expect((await stored("alice")).lastUsed).toBeDefined();
    }, 90_000);

    it("signs in through passkey autofill, and with a passkey that is not discoverable after the username", async () => {
      await call("browser_navigate", { url: `${rp.site}/autofill` });
      const auto = await call("browser_login", { site: "local" });
      expect(auto.error, auto.text).toBe(false);
      expect(auto.text).toContain('Signed in with the stored passkey "turno alice"');
      expect(await statusSoon(/signed in as alice/)).toMatch(/signed in as alice/);

      const before = (await stored("bob")).signCount;
      await call("browser_navigate", { url: `${rp.site}/nd` });
      const nd = await call("browser_login", { site: "local", method: "passkey" });
      expect(nd.error, nd.text).toBe(false);
      expect(nd.text).toContain('"turno bob"');
      expect(await statusSoon(/signed in as bob/)).toMatch(/signed in as bob/);
      expect((await stored("bob")).signCount).toBeGreaterThan(before);
    }, 90_000);

    it("signs in to a relying party in a cross-origin iframe", async () => {
      await call("browser_navigate", { url: `${rp.embed}/embed?src=${encodeURIComponent(`${rp.site}/signin`)}` });
      const ref = await refOf("Sign in with a passkey");
      expect(ref).toMatch(/^f\d+e\d+$/);
      const login = await call("browser_login", { site: "local", ref });
      expect(login.error, login.text).toBe(false);
      expect(await statusSoon(/signed in as alice/)).toMatch(/signed in as alice/);
    }, 90_000);

    it("refuses a relying party it holds no passkey for, and gives nothing to a tab that leaves the site", async () => {
      await call("browser_navigate", { url: `${rp.site}/signin` });
      const mismatch = await call("browser_login", { site: "multi", method: "passkey", _meta: { json: true } });
      expect(mismatch.error).toBe(true);
      expect(passkeyOf(mismatch.text)).toBe("failed: rp mismatch");

      // The page's button takes the tab to another origin of the same relying party, which asks
      // a moment after it loads: the authenticator went with the navigation's request.
      await call("browser_navigate", { url: `${rp.site}/leave` });
      const left = await call("browser_login", { site: "local", method: "passkey", _meta: { json: true } });
      expect(passkeyOf(left.text)).toBe("left");
      await new Promise((r) => setTimeout(r, 3_000));
      const after = await call("browser_snapshot");
      expect(after.text).toContain(rp.other);
      expect(after.text).not.toMatch(/signed in as/);
    }, 90_000);

    it("registers a passkey with browser_passkey_register (ES256 only, though the site offers more), then signs in with it", async () => {
      await call("browser_navigate", { url: `${rp.site}/add` });
      const ref = await refOf("Add a passkey");
      const added = await call("browser_passkey_register", { site: "reg", ref });
      expect(added.error, added.text).toBe(false);
      expect(added.text).toMatch(/Stored a new passkey for "reg" \(relying party localhost\)/);
      expect(await statusSoon(/registered|failed/)).toContain("registered");
      const [made] = (await readCredential("pk", "reg", { env: sb.env })).passkeys!;
      expect(made).toMatchObject({ rpId: RP_ID, discoverable: true, origin: "registered", userName: "carol" });
      expect(made!.label).toMatch(/^turno pk@/);
      keys.push(made!);

      await call("browser_navigate", { url: `${rp.site}/signin` });
      const login = await call("browser_login", { site: "reg", method: "passkey" });
      expect(login.error, login.text).toBe(false);
      // carol is the site's vault username too: the page shows it, the result never does.
      const status = await statusSoon(/signed in as/);
      expect(status).toMatch(/signed in as \[vault: reg username\]/);
      expect(status).not.toContain("carol");
    }, 90_000);

    it("refuses a site that accepts RS256 only, and stores nothing", async () => {
      const before = (await readCredential("pk", "reg", { env: sb.env })).passkeys!.length;
      await call("browser_navigate", { url: `${rp.site}/add?alg=rs` });
      const ref = await refOf("Add a passkey");
      const refused = await call("browser_passkey_register", { site: "reg", ref, label: "turno rs" });
      expect(refused.error).toBe(true);
      expect(refused.text).toMatch(/offers no ES256/);
      expect(await statusSoon(/failed/)).toContain("failed: NotSupportedError");
      expect((await readCredential("pk", "reg", { env: sb.env })).passkeys!.length).toBe(before);
    }, 90_000);

    it("stops a passkey sign-in before its click when the page does not let its watch be set within 10 s", async () => {
      await call("browser_navigate", { url: `${rp.site}/signin?busy=14000&busyAt=2` });
      const ref = await refOf("Sign in with a passkey");
      const login = await call("browser_login", { site: "local", ref, _meta: { json: true } });
      expect(login.error, login.text).toBe(true);
      expect(login.text).toContain("the passkey watch could not be set on the page within 10 s");
      // The page frees at 14 s: the click the sign-in did not make does not come then.
      const status = await statusSoon(/signed in as|failed/, 6_000);
      expect(status).toContain("waiting");
    }, 90_000);

    it("stops a registration before its click when the page does not let its watch be set within 10 s", async () => {
      const before = (await readCredential("pk", "reg", { env: sb.env })).passkeys?.length ?? 0;
      await call("browser_navigate", { url: `${rp.site}/add?busy=14000&busyAt=1` });
      const ref = await refOf("Add a passkey");
      const added = await call("browser_passkey_register", { site: "reg", ref, label: "turno busy" });
      expect(added.error, added.text).toBe(true);
      expect(added.text).toContain("Nothing was clicked: the passkey watch could not be set on the page within 10 s");
      const status = await statusSoon(/registered|failed/, 6_000);
      expect(status).toContain("new");
      expect((await readCredential("pk", "reg", { env: sb.env })).passkeys?.length ?? 0).toBe(before);
    }, 90_000);
  },
);
