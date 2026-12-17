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
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { writeIdentitySettings } from "../src/settings.js";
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
  // A form that loads the sign-in page by POST.
  "/post": (q) =>
    `<title>Continue</title><form method="post" action="${q.get("to") ?? "/signin"}"><button>Continue</button></form>`,
  // A sign-in page whose button asks, then follows a link that loads no document (204); one that asks only once.
  "/signin-204": () =>
    `<title>Sign in</title>${CLIENT}<button onclick="signIn({}); setTimeout(() => { location.href = '/nocontent'; }, 200)">Sign in with a passkey</button>`,
  "/signin-once": () =>
    `<title>Sign in</title>${CLIENT}<button onclick="if (!sessionStorage.asked) { sessionStorage.asked = 1; signIn({}); }">Sign in with a passkey</button>`,
  // A button named by aria-labelledby, and one by its value, each after a button with no name;
  // two buttons of the same name.
  "/signin-labelled": () =>
    `<title>Sign in</title>${CLIENT}<button onclick="status('wrong button')"></button><span id="pk">Passkey login</span><button aria-labelledby="pk" onclick="signIn({})"></button>`,
  "/signin-value": () =>
    `<title>Sign in</title>${CLIENT}<button onclick="status('wrong button')"></button><input type="button" value="Passkey sign in" onclick="signIn({})">`,
  "/signin-twice": () =>
    `<title>Sign in</title>${CLIENT}<button onclick="signIn({})">Passkey</button><button onclick="signIn({})">Passkey</button>`,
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

/** The relying party: its users' credentials, shared by every origin it serves. */
interface Rp {
  credentials: Map<string, { user: string; credential: WebAuthnCredential }>;
  servers: Server[];
  /** http://localhost:<port> of the site, of another origin, and the embedding page's origin. */
  site: string;
  other: string;
  embed: string;
  /** Requests per "<method> <path>". */
  hits: Map<string, number>;
}

async function body(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}

async function relyingParty(): Promise<Rp> {
  const rp = { credentials: new Map(), servers: [], hits: new Map() } as unknown as Rp;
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
        const hit = `${req.method} ${url.pathname}`;
        rp.hits.set(hit, (rp.hits.get(hit) ?? 0) + 1);
        if (url.pathname === "/nocontent") {
          res.statusCode = 204;
          res.end();
          return;
        }
        const page = PAGES[url.pathname];
        res.setHeader("content-type", "text/html; charset=utf-8");
        let html = page ? page(url.searchParams, rp.other) : "<title>404</title>";
        if (url.pathname === "/signin" && url.searchParams.has("auto"))
          html += "<script>setTimeout(() => signIn({}), 1500)</script>";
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
  const browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(sb.env) });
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

      // The same button again, as the agent's own click: the person's ceremony, which nobody
      // answers here, so the page keeps waiting and the result says only the person can.
      const counted = (await stored("alice")).signCount;
      const clicked = await call("browser_click", {
        element: "Sign in with a passkey",
        target: ref,
        _meta: { json: true },
      });
      const later = clicked.text.includes('"passkey"')
        ? clicked.text
        : (await call("browser_tabs", { action: "list", _meta: { json: true } })).text;
      expect(passkeyOf(later)).toMatchObject({ op: "get", unseen: true });
      expect(await statusSoon(/count/, 2_000)).not.toMatch(new RegExp(`count ${counted + 1}`));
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

    // Last: the consenting identity takes pk's passkeys with their current sign counts.
    const consenting = async () => {
      if (!(await readCredential("mine", "local", { env: sb.env }).catch(() => undefined))) {
        addIdentity("mine", sb.env);
        writeIdentitySettings("mine", { consent: "full" }, sb.env);
        for (const key of (await readCredential("pk", "local", { env: sb.env })).passkeys!)
          await vaultAddPasskey("mine", "local", key, { env: sb.env, urls: [`${rp.site}/`] });
      }
      const own = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "--identity", "mine", "--headless"],
        env: sb.env as Record<string, string>,
        cwd: sb.home,
        stderr: "pipe",
      });
      const first = client;
      client = new Client({ name: "vault-passkey-consent", version: "0.0.0" });
      onTestFinished(async () => {
        client = first;
        await own.close().catch(() => {});
      });
      await client.connect(own);
    };
    const count = async () =>
      (await readCredential("mine", "local", { env: sb.env })).passkeys!.find((p) => p.userName === "alice")!.signCount;
    /** Navigates, clicks the passkey button so the page's own request waits, and returns its ref. */
    const asking = async (path: string, label = "Sign in with a passkey") => {
      await call("browser_navigate", { url: `${rp.site}${path}` });
      const ref = await refOf(label);
      await call("browser_click", { element: label, target: ref });
      return ref;
    };

    it("under consent, reloads a GET page to end its own passkey request and signs in; a POST page is left to the agent", async () => {
      await consenting();
      await call("browser_navigate", { url: `${rp.site}/signin` });
      const ref = await refOf("Sign in with a passkey");
      const asked = await call("browser_click", {
        element: "Sign in with a passkey",
        target: ref,
        _meta: { json: true },
      });
      const note = asked.text.includes('"passkey"')
        ? asked.text
        : (await call("browser_tabs", { action: "list" })).text;
      expect(note).toMatch(/the vault holds one for this site: call browser_login with method \\?"passkey\\?"/);
      const before = await count();
      const login = await call("browser_login", { site: "local", ref, _meta: { json: true } });
      expect(login.error, login.text).toBe(false);
      expect(login.text).toContain(
        "Reloaded the page to end its pending passkey request, then signed in from the vault.",
      );
      expect(await statusSoon(/signed in as alice/)).toMatch(/signed in as alice/);
      expect(await count()).toBe(before + 1);

      // A sign-in page a POST loaded: no reload (it would send the form again), only the note.
      await call("browser_navigate", { url: `${rp.site}/post` });
      await call("browser_click", { element: "Continue", target: await refOf("Continue") });
      const posted = await refOf("Sign in with a passkey");
      await call("browser_click", { element: "Sign in with a passkey", target: posted });
      const held = await call("browser_login", { site: "local", ref: posted });
      expect(held.error).toBe(true);
      expect(held.text).toMatch(/send a form again: navigate to the sign-in page yourself/);
      expect(held.text).not.toContain("Reloaded the page");
      expect(rp.hits.get("POST /signin")).toBe(1);
      // The same after a link of that page loaded no document (204): the form is not sent again.
      await call("browser_navigate", { url: `${rp.site}/post?to=/signin-204` });
      await call("browser_click", { element: "Continue", target: await refOf("Continue") });
      await call("browser_click", { element: "Sign in with a passkey", target: await refOf("Sign in with a passkey") });
      // After a 204 the snapshot's refs go stale (a Playwright limit): browser_login finds the button itself.
      const after204 = await call("browser_login", { site: "local" });
      expect(after204.text).not.toContain("Reloaded the page");
      expect(rp.hits.get("POST /signin-204")).toBe(1);
      expect(await count()).toBe(before + 1);
    }, 120_000);

    it("under consent, finds the same element after the reload or clicks nothing", async () => {
      await consenting();
      // Named by aria-labelledby, or by its value, after a button with no name: the right one signs in.
      let before = await count();
      for (const [path, label] of [
        ["/signin-labelled", "Passkey login"],
        ["/signin-value", "Passkey sign in"],
      ] as const) {
        const ref = await asking(path, label);
        const login = await call("browser_login", { site: "local", ref });
        expect(login.error, login.text).toBe(false);
        expect(login.text).not.toContain("wrong button");
        expect(await statusSoon(/signed in as alice/)).toMatch(/signed in as alice/);
        expect(await count()).toBe(++before);
      }
      // Two buttons of the same name: no reload, no click.
      const twice = await asking("/signin-twice", "Passkey");
      const loads = rp.hits.get("GET /signin-twice");
      const refused = await call("browser_login", { site: "local", ref: twice });
      expect(refused.text).toMatch(/has no accessible name of its own to find it again/);
      expect(rp.hits.get("GET /signin-twice")).toBe(loads);
      expect(await count()).toBe(before);
    }, 120_000);

    it("under consent, gives no vault note for another site's frame", async () => {
      await consenting();
      // A frame of an origin the vault does not hold asks: the note is not the vault's.
      await call("browser_navigate", { url: `${rp.site}/embed?src=${encodeURIComponent(`${rp.other}/signin`)}` });
      const framed = await refOf("Sign in with a passkey");
      const asked = await call("browser_click", { element: "Sign in with a passkey", target: framed });
      const notes = `${asked.text}\n${(await call("browser_tabs", { action: "list" })).text}`;
      expect(notes).not.toContain("the vault holds one for this site");
    }, 120_000);

    it("under consent, says the sign-in failed after a reload that did not get through", async () => {
      await consenting();
      const ref = await asking("/signin-once");
      const login = await call("browser_login", { site: "local", ref });
      expect(login.error).toBe(true);
      expect(login.text).toContain(
        "Reloaded the page to end its pending passkey request; the sign-in did not go through.",
      );
      expect(login.text).not.toContain("then signed in");
    }, 120_000);
  },
);
