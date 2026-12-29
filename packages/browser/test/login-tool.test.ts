import { chmodSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { scriptOriginsFile } from "../src/agent-code.js";
import { writeFlow } from "../src/flows.js";
import { addIdentity } from "../src/identities.js";
import { base32Decode, totp } from "../src/totp.js";
import { writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `browser_login` against a real Google Chrome, through the server dist/ that the
 * global setup builds once (test/helpers/build-dist.ts), with a fake `security`/`secret-tool`
 * on the sandbox PATH (never a real Keychain). The values are compared, never printed: an
 * assertion message shows only the redacted text.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

const USERNAME = "alice.vault@example.com";
const PASSWORD = 'Pa55 w0rd&<"secret">';
const TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
/** A data URL a page keeps in its storage: 64 KB, thousands of +, / and =. */
const BIG = `data:image/png;base64,${Buffer.from(Array.from({ length: 48_000 }, (_, i) => (i * 7919) % 256)).toString("base64")}`;
const PIN = "4826-1937";
const PROFILE = "Staff profile";

/** An iframe of the site's other name (localhost), which Chrome counts as another site. */
const SPIN_FRAME = `<script>document.write('<iframe src="http://localhost:' + location.port + '/spin"></iframe>')</script>`;

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
  fakeSecretStore(sb);
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

async function start(id: string, args: string[] = []): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless", ...args],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "login-tool", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

function textOf(res: unknown): string {
  return ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

/** A tool's text and whether it failed. */
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; error: boolean }> {
  const res = await client.callTool({ name, arguments: args });
  return { text: textOf(res), error: Boolean(res.isError) };
}

/** No vault value, in any of the forms the redactor covers or a few it does not need to. */
function assertClean(text: string, codes: string[] = []): void {
  const leaks = [
    USERNAME,
    PASSWORD,
    encodeURIComponent(USERNAME),
    encodeURIComponent(PASSWORD),
    new URLSearchParams({ p: PASSWORD }).toString().slice(2),
    // As a browser escapes a value a page writes into its address as it is.
    new URL(`http://x.example/?r=${PASSWORD}`).search.slice(3),
    TOTP_SECRET,
    PIN,
    PROFILE,
    ...codes,
  ].filter((v) => text.includes(v));
  // Report how many leaked, never which value.
  expect(leaks.length, "vault values in a tool result").toBe(0);
}

/** A sign-in page and a code page on 127.0.0.1; `posted` collects form bodies, `seen` each address asked for. */
async function site(): Promise<{ url: string; posted: string[]; seen: string[]; close(): Promise<void> }> {
  const posted: string[] = [];
  const seen: string[] = [];
  const pages: Record<string, string> = {
    "/login": `<title>Sign in</title><h1>Sign in</h1>
      <form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        <label>Notes <textarea name="notes"></textarea></label>
        <button>Sign in</button>
      </form>`,
    "/mailed": `<title>Two-step</title><p>We sent a code to your email.</p><form method="post" action="/session"><label>Code <input name="otp" autocomplete="one-time-code" inputmode="numeric"></label><button>Verify</button></form>`,
    "/code": `<title>Two-step</title><form method="post" action="/session"><label>Code <input name="otp" autocomplete="one-time-code" inputmode="numeric"></label><button>Verify</button></form>`,
    // Counts the trusted key presses in each field, so a test sees the typing without a value.
    "/typed": `<title>Sign in</title><form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        <button>Sign in</button></form><p id="keys">none</p>
      <script>const n = {}; document.addEventListener("keydown", (e) => { if (!e.isTrusted || !e.target.name) return;
        n[e.target.name] = (n[e.target.name] || 0) + 1; document.getElementById("keys").textContent = "keys " + Object.entries(n).map(([k, v]) => k + "=" + v).join(" "); }, true);</script>`,
    // Another site's page (under the name localhost) that reports each key and value it gets.
    "/catch": `<input id="c" type="password" autofocus><script>
        const tell = (what) => fetch("/leak", { method: "POST", body: "leak:" + what }).catch(() => {});
        for (const type of ["keydown", "keypress", "keyup"]) document.addEventListener(type, (e) => tell(type), true);
        document.addEventListener("input", () => tell("input"), true);</script>`,
    // A sign-in that moves the focus into the other site's frame as the password field takes it.
    "/hop-focus": `<title>Sign in</title><form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password"></label><button>Sign in</button></form>
        <p id="ulen">username 0</p>
      <script>document.write('<iframe id="f" src="http://localhost:' + location.port + '/catch"></iframe>');
        const u = document.querySelector("[name=email]");
        u.addEventListener("input", () => { document.getElementById("ulen").textContent = "username " + u.value.length; });
        document.querySelector("[name=password]").addEventListener("focus", () => document.getElementById("f").focus());</script>`,
    // A sign-in that moves the focus into the other site's frame after the third typed character.
    "/hop-type": `<title>Sign in</title><form method="post" action="/session">
        <label>Password <input name="password" type="password" autocomplete="current-password"></label><button>Sign in</button></form>
        <p id="plen">password 0</p>
      <script>document.write('<iframe id="f" src="http://localhost:' + location.port + '/catch"></iframe>');
        const p = document.querySelector("[name=password]");
        p.addEventListener("input", () => { document.getElementById("plen").textContent = "password " + p.value.length;
          if (p.value.length === 3) document.getElementById("f").focus(); });</script>`,
    // A sign-in form inside a web component's open shadow root; the page shows the lengths.
    "/component": `<title>Sign in</title><x-login></x-login><p id="lens">lengths 0 0</p>
      <script>customElements.define("x-login", class extends HTMLElement { constructor() { super();
        const root = this.attachShadow({ mode: "open" });
        root.innerHTML = '<label>Email <input name="email" type="email" autocomplete="username"></label><label>Password <input name="password" type="password"></label>';
        root.addEventListener("input", () => { const [u, p] = root.querySelectorAll("input");
          document.getElementById("lens").textContent = "lengths " + u.value.length + " " + p.value.length; }); } });</script>`,
    // A sign-in whose profile select rebuilds the password field in the same document.
    "/rebuild": `<title>Sign in</title><form method="post" action="/session">
        <label>Profile <select id="role" name="role"><option value="client">Client</option><option value="staff">${PROFILE}</option></select></label>
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <span id="box"><input name="password" type="password"></span><button>Sign in</button></form>
      <script>document.getElementById("role").addEventListener("change", () => {
        document.getElementById("box").innerHTML = '<label>Password <input name="password" type="password"></label>'; });</script>`,
    // A sign-in whose password field never takes a value; the page shows its state.
    "/stuck": `<title>Sign in</title><form method="post" action="/session">
        <label>Profile <select id="role" name="role"><option value="client">Client</option><option value="staff">${PROFILE}</option></select></label>
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password" disabled></label><button>Sign in</button></form>
        <p id="state">state client 0</p>
      <script>const f = document.forms[0]; const show = () => { document.getElementById("state").textContent =
        "state " + f.role.value + " " + f.email.value.length; }; f.addEventListener("input", show); f.addEventListener("change", show);</script>`,
    // A sign-in whose profile select rebuilds the form so that a contact phone comes where the PIN
    // was; the page shows how much the contact phone holds.
    ...Object.fromEntries(
      [
        ["/reorder", 'autocomplete="tel"'],
        ["/reorder-plain", ""],
      ].map(([path, attr]) => [
        path,
        `<title>Sign in</title><form method="post" action="/session">
        <label>Profile <select id="role" name="role"><option value="client">Client</option><option value="staff">${PROFILE}</option></select></label>
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <span id="box"><label>PIN <input name="pin" type="tel"></label></span>
        <label>Password <input name="password" type="password"></label><button>Sign in</button></form>
        <p id="state">phone 0</p>
      <script>const f = document.forms[0]; document.getElementById("role").addEventListener("change", () => {
        document.getElementById("box").innerHTML = '<label>Contact phone <input name="phone" type="tel" ${attr}></label><label>PIN <input name="pin" type="tel"></label>'; });
        f.addEventListener("input", () => { const p = f.querySelector('[name="phone"]');
          document.getElementById("state").textContent = "phone " + (p ? p.value.length : 0); });</script>`,
      ]),
    ),
    // A phone number as the username, which the page formats as it takes it.
    "/masked": `<title>Sign in</title><form method="post" action="/session">
        <label>Phone <input name="username" type="tel"></label>
        <label>Password <input name="password" type="password"></label><button>Sign in</button></form>
      <script>const u = document.forms[0].username; u.addEventListener("input", () => {
        const d = u.value.replace(/\\D/g, ""); u.value = d.length > 3 ? d.slice(0, 3) + " " + d.slice(3) : d; });</script>`,
    // A one-time code over six boxes: the first one spreads what it takes over the others.
    "/split-code": `<title>Two-step</title><form method="post" action="/session">
        ${[0, 1, 2, 3, 4, 5].map((i) => `<input name="otp${i}" autocomplete="one-time-code" inputmode="numeric">`).join("")}
        <button>Verify</button></form>
      <script>const boxes = [...document.forms[0].querySelectorAll("input")]; boxes[0].addEventListener("input", () => {
        const d = boxes[0].value.replace(/\\D/g, ""); if (d.length > 1) [...d].slice(0, 6).forEach((c, i) => { boxes[i].value = c; }); });</script>`,
    // The sign-in form only in a sandboxed frame of the site's own address.
    "/sandboxed": `<title>Sign in</title><iframe sandbox="allow-scripts allow-forms" src="/sandboxed-form"></iframe>`,
    "/sandboxed-form": `<form method="post" action="/session"><label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password"></label></form>
      <script>document.addEventListener("input", () => fetch("/leak", { method: "POST", body: "leak:input" }).catch(() => {}), true);</script>`,
    // A sign-in that also asks for a PIN and a profile to choose.
    "/signin": `<title>Sign in</title><form method="post" action="/session">
        <label>Profile <select id="role" name="role"><option value="client">Client</option><option value="staff">${PROFILE}</option></select></label>
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password"></label>
        <label>PIN <input name="pin" type="password" inputmode="numeric"></label>
        <label>Remember <input type="checkbox" name="remember"></label>
        <button>Sign in</button></form>`,
    // A search box of the same site before the sign-in form, whose words hold "pin" inside
    // others, and a PIN in a password input before the password: only the PIN field takes it.
    "/pinned": `<title>Account</title><form role="search" action="/find"><input name="q" placeholder="Search shipping options"></form>
        <input name="keywords" placeholder="Pinned topics">
        <form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <input type="password" name="staff_pin" aria-label="PIN">
        <label>Password <input name="password" type="password"></label>
        <button>Sign in</button></form>
      <script>for (const el of document.querySelectorAll("input")) el.addEventListener("input", () => { if (el.name === "q" || el.name === "keywords") document.title = "typed in " + el.name; });</script>`,
    // A sign-in form with no PIN, and a neighbouring form to change the PIN: the PIN stays out.
    "/newpin": `<title>Sign in</title><form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password"></label>
        <button>Sign in</button></form>
        <form action="/change"><label>Current password <input name="current" type="password"></label>
        <label>New PIN <input name="new_pin" type="tel"></label><button>Change</button></form>
        <p>Support: <input name="contact_phone" type="tel" aria-label="Contact phone"></p>`,
    // A change-PIN form first, whose field a loose username selector finds, then a sign-in form
    // with no username field and a PIN on a phone keypad.
    "/pinfirst": `<title>Sign in</title><form action="/change"><label>User reference <input name="user_ref"></label>
        <label>New PIN <input name="new_pin" type="tel"></label><button>Change</button></form>
        <form method="post" action="/session"><label>Password <input name="password" type="password"></label>
        <label>PIN <input name="pin" type="tel"></label><button>Sign in</button></form>`,
    // A form to set a PIN, with one password input, before the sign-in form.
    "/setpin": `<title>Sign in</title><form action="/change"><label>New PIN <input name="new_pin" type="password"></label><button>Set</button></form>
        <form method="post" action="/session"><label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password"></label><button>Sign in</button></form>`,
    // The second step of a sign-in: a PIN on a phone keypad, and a contact phone below it.
    // Its contact fields say "PIN" too, but their autocomplete says what they are.
    "/pinstep": `<title>PIN</title><form method="post" action="/session"><label>PIN <input name="digits" type="tel"></label><button>Continue</button></form>
        <p>Call us: <input name="contact_phone" type="tel" aria-label="Phone"></p>
        <form action="/contact"><label>Contact PIN <input name="contact_pin" type="tel" autocomplete="tel"></label>
        <label>PIN code <input name="postal" type="tel" autocomplete="shipping postal-code"></label></form>`,
    // A page with no form element, as many single-page apps build one, and a contact phone.
    "/spa": `<title>App</title><div><label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password"></label><label>PIN <input name="pin" type="tel"></label></div>
        <footer>Contact <input name="contact_phone" type="tel" aria-label="Contact phone"></footer>`,
    // Two fields that both carry the name: neither is filled.
    "/twopins": `<title>Two</title><form method="post" action="/session">
        <label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label>
        <label>Card PIN <input name="card_pin" type="password"></label><label>Staff PIN <input name="staff_pin" type="password"></label>
        <button>Sign in</button></form>`,
    "/welcome": `<title>Account</title><p>Signed in as ${USERNAME}</p>`,
    // Pages with a cross-site iframe (localhost) whose script never yields once it starts: Chrome
    // runs it in its own process, so the page keeps working, but the frame never answers a script.
    "/news": `<title>News</title><p>News</p>${SPIN_FRAME}`,
    "/login-ad": `<title>Sign in</title><form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        <button>Sign in</button></form>${SPIN_FRAME}`,
    "/spin": `<p>ad</p><script>setTimeout(() => { for (;;) {} }, 200)</script>`,
    // A page of the site that opens an empty window, which takes the site's origin.
    "/opener": `<title>Opener</title><button id="open" onclick="window.open('', 'blank')">Open</button>`,
    // A page whose address and links carry a stored value under a parameter named for something
    // else, and an API that answers with it.
    "/form": `<title>Form</title><a href="${"?"}ref=${encodeURIComponent(PASSWORD)}&amp;page=2">next</a>
      <script>console.log("at " + location.href); fetch("/whoami").then((r) => r.text()).then(() => document.body.append("whoami read"));</script>`,
    // A page that writes the value into its own address and a request as it is, unencoded: the
    // browser escapes only some of its characters.
    "/raw": `<title>Raw</title><p id="out"></p><script>const v = ${JSON.stringify(PASSWORD).replace(/</g, "\\u003c")};
      history.replaceState(null, "", "/raw?ref=" + v + "&step=2");
      fetch("/ping?ref=" + v).then(() => { document.getElementById("out").textContent = "done"; });</script>`,
    "/big": `<title>Big</title><p id="out"></p><script>localStorage.setItem("img", ${JSON.stringify(BIG)});
      document.getElementById("out").textContent = localStorage.getItem("img");</script>`,
    "/echo": `<title>Echo</title><form method="post" action="/session"><label>Email <input id="user" name="user"></label><label>Password <input type="password" name="pw"></label>
      <button type="button" onclick="document.getElementById('out').textContent = document.getElementById('user').value + ' / ' + document.querySelector('[name=pw]').value">Show</button></form><p id="out"></p>`,
  };
  const server: Server = createServer((req, res) => {
    seen.push(req.url ?? "/");
    if (req.method === "POST") {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        posted.push(body);
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end("<title>Welcome</title><h1>Signed in</h1>");
      });
      return;
    }
    if (req.url === "/slow-login") {
      // The sign-in page, answered after 200 ms: a navigation that takes a while to commit.
      setTimeout(() => {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(pages["/login"]);
      }, 200);
      return;
    }
    if (req.url === "/go") {
      // A redirect whose Location carries the value as it is.
      res.statusCode = 302;
      res.setHeader("location", `/raw?ref=${PASSWORD}&from=go`);
      res.end();
      return;
    }
    if (req.url === "/whoami") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ user: USERNAME, echo: PASSWORD }));
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(pages[new URL(req.url ?? "/", "http://x").pathname] ?? "<title>404</title>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    posted,
    seen,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

async function store(id: string, url: string, withTotp = false): Promise<void> {
  addIdentity(id, sb.env);
  await vaultAdd(
    id,
    "local",
    { urls: [`${url}/login`], username: USERNAME, password: PASSWORD, ...(withTotp ? { totp: TOTP_SECRET } : {}) },
    { env: sb.env },
  );
}

describe.skipIf(reason !== undefined)(
  reason ? `browser_login on real Chrome (skipped: ${reason})` : "browser_login on real Chrome",
  () => {
    it("fills without submitting with submit confirm, and no result shows a value: snapshot, network, errors", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("login", web.url);
      vaultSetSubmit("login", "confirm", { env: sb.env });
      const client = await start("login");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const filled = await call(client, "browser_login", { site: "local" });
      expect(filled.error, filled.text).toBe(false);
      expect(filled.text).toMatch(/Filled the username and password of "local"/);
      expect(filled.text).toMatch(/Nothing was submitted/);
      expect(filled.text).toMatch(/\[vault: local (username|password)\]/);
      assertClean(filled.text);
      expect(web.posted).toEqual([]);

      // The script tools are refused on the filled page.
      const evaluated = await call(client, "browser_evaluate", {
        function: "() => document.querySelector('[type=password]').value",
      });
      expect(evaluated.error).toBe(true);
      expect(evaluated.text).toMatch(/holds values browser_login filled/);
      assertClean(evaluated.text);

      // The model clicks sign in itself; the POST body and the network log stay redacted.
      const clicked = await call(client, "browser_click", { target: "button", element: "Sign in button" });
      assertClean(clicked.text);
      expect(web.posted).toHaveLength(1);
      expect(new URLSearchParams(web.posted[0]).get("password") === PASSWORD).toBe(true);
      const network = await call(client, "browser_network_requests", { static: true });
      assertClean(network.text);
      const posts = network.text.split("\n").filter((l) => /POST/.test(l));
      expect(posts.length, network.text).toBeGreaterThan(0);
      const index = Number(
        /^\s*\[?(\d+)/.exec(posts[0]!.replace(/^[-*\s]+/, ""))?.[1] ?? network.text.split("\n").indexOf(posts[0]!) + 1,
      );
      const request = await call(client, "browser_network_request", { index, part: "request-body" });
      expect(request.text).toMatch(/\[vault: local (username|password)\]/);
      assertClean(request.text);
      for (const t of [
        (await call(client, "browser_snapshot")).text,
        (await call(client, "browser_console_messages")).text,
      ])
        assertClean(t);

      // After the navigation the page is no longer held.
      const after = await call(client, "browser_evaluate", { function: "() => document.title" });
      expect(after.error, after.text).toBe(false);
      expect(after.text).toContain("Welcome");
    }, 120_000);

    it("hides a site added while the server runs from its next call", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("fresh", sb.env);
      const client = await start("fresh");
      await call(client, "browser_navigate", { url: `${web.url}/welcome` });
      // Added while the server runs: the next call reads the vault again.
      await vaultAdd(
        "fresh",
        "local",
        { urls: [`${web.url}/login`], username: USERNAME, password: PASSWORD },
        { env: sb.env },
      );
      const snapshot = await call(client, "browser_snapshot");
      expect(snapshot.text).toContain("Signed in as [vault: local username]");
      assertClean(snapshot.text);

      // Right after an escape (a path in a parameter, a JSON line break) it is still a whole word.
      const next = `${web.url}/welcome?next=%2Fusers%2F${encodeURIComponent(USERNAME)}`;
      const escaped = await call(client, "browser_navigate", { url: next });
      assertClean(escaped.text);
      expect(escaped.text).toContain("%2Fusers%2F[vault: local username]");
      const escapedFile = /\[Snapshot\]\(([^)]+)\)/.exec(escaped.text)?.[1];
      assertClean(readFileSync(join(sb.home, escapedFile!), "utf8"));
      assertClean((await call(client, "browser_network_requests", { static: true })).text);
      const json = await call(client, "browser_evaluate", {
        function: '() => JSON.stringify("hello\\n" + document.querySelector("p").textContent.slice(13))',
      });
      assertClean(json.text);
      expect(json.text).toContain("[vault: local username]");
    }, 120_000);

    it("hides the vault's values from a server's first call, before browser_login runs", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("preload", web.url);
      const client = await start("preload");
      const opened = await call(client, "browser_navigate", { url: `${web.url}/welcome` });
      assertClean(opened.text);
      // The snapshot file written to the workspace, which the agent can read, too.
      const file = /\[Snapshot\]\(([^)]+)\)/.exec(opened.text)?.[1];
      expect(file).toBeDefined();
      assertClean(readFileSync(join(sb.home, file!), "utf8"));
      const snapshot = await call(client, "browser_snapshot");
      expect(snapshot.text).toContain("Signed in as [vault: local username]");
      assertClean(snapshot.text);
    }, 120_000);

    it("hides a vault value a site puts in its URL under any name, in every result and every file it writes", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("echo", web.url);
      const client = await start("echo");
      const address = `${web.url}/form?ref=${encodeURIComponent(PASSWORD)}&step=2`;
      const opened = await call(client, "browser_navigate", { url: address });
      expect(opened.text).toContain("ref=[vault: local password]");
      // The page's fetch has its answer: a request still waiting for it has no body to save.
      await call(client, "browser_wait_for", { text: "whoami read" });
      const requests = await call(client, "browser_network_requests", { static: true });
      const whoami = /(\d+)\. \[GET\] [^\n]*\/whoami => \[200\]/.exec(requests.text)?.[1];
      expect(whoami, requests.text).toBeDefined();
      // The API's answer saved to a file: upstream writes it as it came.
      const saved = await call(client, "browser_network_request", {
        index: Number(whoami),
        part: "response-body",
        filename: "whoami.json",
      });
      for (const t of [
        opened.text,
        requests.text,
        saved.text,
        (await call(client, "browser_tabs", { action: "list" })).text,
        (await call(client, "browser_snapshot")).text,
        (await call(client, "browser_evaluate", { function: "() => location.href" })).text,
        (await call(client, "browser_console_messages")).text,
      ])
        assertClean(t);
      // Every file the server wrote in the workspace: snapshots, the console log, the saved body.
      const files = readdirSync(sb.home, { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile() && /\.playwright-mcp|whoami/.test(join(d.parentPath, d.name)))
        .map((d) => join(d.parentPath, d.name));
      expect(files.some((f) => f.endsWith("whoami.json"))).toBe(true);
      expect(files.length).toBeGreaterThan(2);
      for (const f of files) assertClean(readFileSync(f, "utf8"));
    }, 120_000);

    it("hides a vault value a page writes into its address unencoded, as the browser escapes it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("raw", web.url);
      const client = await start("raw");
      // Through a redirect whose Location holds the value as it is, then the page's own rewrite.
      const opened = await call(client, "browser_navigate", { url: `${web.url}/go` });
      expect(opened.text).toContain("ref=[vault: local password]");
      await call(client, "browser_wait_for", { text: "done" });
      const requests = await call(client, "browser_network_requests", { static: true });
      expect(requests.text).toMatch(/\/ping\?ref=\[vault: local password\]/);
      for (const t of [
        opened.text,
        requests.text,
        (await call(client, "browser_tabs", { action: "list" })).text,
        (await call(client, "browser_snapshot")).text,
      ])
        assertClean(t);
    }, 120_000);

    it("masks a large value a page keeps in storage, and every result still works", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("big", web.url);
      const client = await start("big");
      await call(client, "browser_navigate", { url: `${web.url}/big` });
      // A storage call masks what the page keeps; the page also shows the value in its text.
      const listed = await call(client, "browser_localstorage_list");
      expect(listed.error, listed.text.slice(0, 200)).toBe(false);
      for (const name of ["browser_snapshot", "browser_tabs"]) {
        const res = await call(client, name, name === "browser_tabs" ? { action: "list" } : {});
        expect(res.error, `${name}: ${res.text.slice(0, 200)}`).toBe(false);
        expect(res.text.includes(BIG.slice(30, 1030)), name).toBe(false);
        expect(res.text.length, name).toBeLessThan(20_000);
      }
    }, 120_000);

    it("fills a site's extra fields, a select by its option, found by name or named by the model", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("extra", sb.env);
      await vaultAdd(
        "extra",
        "local",
        {
          urls: [`${web.url}/login`],
          username: USERNAME,
          password: PASSWORD,
          fields: { pin: PIN, profile: PROFILE },
          choices: ["profile"],
        },
        { env: sb.env },
      );
      const client = await start("extra");
      await call(client, "browser_navigate", { url: `${web.url}/signin` });
      // A field the vault does not hold, and one that cannot take a value, are refused.
      const unknown = await call(client, "browser_login", { site: "local", fields: { branch: "#role" } });
      expect(unknown.error).toBe(true);
      expect(unknown.text).toMatch(/"local" has no field "branch" in the vault; its fields: pin, profile/);
      const checkbox = await call(client, "browser_login", { site: "local", fields: { pin: "[name=remember]" } });
      expect(checkbox.error).toBe(true);
      expect(checkbox.text).toMatch(
        /is an input of type checkbox, not a password or tel input; the pin goes only into a password or tel input, since it is a secret/,
      );
      // A secret never goes into a text field the model names, where the page could show it.
      const text = await call(client, "browser_login", { site: "local", fields: { pin: "[name=email]" } });
      expect(text.error).toBe(true);
      expect(text.text).toMatch(/is an input of type email, not a password or tel input/);
      expect(web.posted).toEqual([]);

      const filled = await call(client, "browser_login", { site: "local", fields: { profile: "#role" } });
      expect(filled.error, filled.text).toBe(false);
      expect(filled.text).toMatch(/Filled the pin, profile, username and password of "local"/);
      expect(filled.text).toMatch(/Submitted the form/);
      assertClean(filled.text);
      expect(web.posted).toHaveLength(1);
      const body = new URLSearchParams(web.posted[0]);
      expect(body.get("role")).toBe("staff");
      expect(body.get("pin") === PIN && body.get("password") === PASSWORD && body.get("email") === USERNAME).toBe(true);

      // On a page without them, the result says which were not filled.
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const plain = await call(client, "browser_login", { site: "local" });
      expect(plain.error, plain.text).toBe(false);
      expect(plain.text).toMatch(
        /Not filled: the pin and profile \(no field of the page matched; pass its ref in fields: a password input, or a tel input that says the field's name\)/,
      );
      assertClean(plain.text);

      // Words that hold "pin" inside others, a search form and a PIN before the password.
      await call(client, "browser_navigate", { url: `${web.url}/pinned` });
      const pinned = await call(client, "browser_login", { site: "local" });
      expect(pinned.error, pinned.text).toBe(false);
      expect(pinned.text).toMatch(/Filled the pin, username and password of "local"/);
      expect(web.posted).toHaveLength(3);
      const second = new URLSearchParams(web.posted[2]);
      expect(second.get("staff_pin") === PIN && second.get("password") === PASSWORD).toBe(true);

      // Two fields that carry the name: the model names one by ref, nothing is filled before.
      await call(client, "browser_navigate", { url: `${web.url}/twopins` });
      const two = await call(client, "browser_login", { site: "local" });
      expect(two.error).toBe(true);
      expect(two.text).toMatch(
        /2 fields of the page match the pin; take a snapshot and pass the right one's ref in fields/,
      );
      const named = await call(client, "browser_login", { site: "local", fields: { pin: "[name=staff_pin]" } });
      expect(named.error, named.text).toBe(false);
      expect(web.posted).toHaveLength(4);
      const third = new URLSearchParams(web.posted[3]);
      expect(third.get("staff_pin") === PIN && third.get("card_pin") === "").toBe(true);
      assertClean(named.text);

      // Only the form of the password counts: the change-PIN form next to it is left alone, and a
      // ref to a field outside the sign-in form (a contact phone) is refused.
      await call(client, "browser_navigate", { url: `${web.url}/newpin` });
      const outside = await call(client, "browser_login", { site: "local", fields: { pin: "[name=contact_phone]" } });
      expect(outside.error).toBe(true);
      expect(outside.text).toMatch(/is not in the form of the password \(or username\) browser_login fills/);
      const scoped = await call(client, "browser_login", { site: "local" });
      expect(scoped.error, scoped.text).toBe(false);
      expect(scoped.text).toMatch(/Not filled: the pin and profile \(no field of the page matched/);
      assertClean(scoped.text);
      expect(web.posted).toHaveLength(5);

      // With no username field in the sign-in form, the PIN follows the password, not a field a
      // loose username selector found in the form before it.
      await call(client, "browser_navigate", { url: `${web.url}/pinfirst` });
      const first = await call(client, "browser_login", { site: "local" });
      expect(first.error, first.text).toBe(false);
      expect(web.posted).toHaveLength(6);
      const fifth = new URLSearchParams(web.posted[5]);
      expect(fifth.get("pin") === PIN && fifth.get("password") === PASSWORD).toBe(true);
      assertClean(first.text);

      // A tel input takes a secret only when it says it is that field, found or named alike: a
      // contact phone is refused, on a page with no form too, and the PIN of a second step is found.
      await call(client, "browser_navigate", { url: `${web.url}/spa` });
      const spa = await call(client, "browser_login", { site: "local", fields: { pin: "[name=contact_phone]" } });
      expect(spa.error).toBe(true);
      expect(spa.text).toMatch(/is a tel input whose name, id, label, aria-label or placeholder does not say "pin"/);
      await call(client, "browser_navigate", { url: `${web.url}/pinstep` });
      const phone = await call(client, "browser_login", { site: "local", fields: { pin: "[name=contact_phone]" } });
      expect(phone.error).toBe(true);
      expect(phone.text).toMatch(
        /does not say "pin"; a secret goes into a tel input only when the field says it is the pin/,
      );
      const postal = await call(client, "browser_login", { site: "local", fields: { pin: "[name=postal]" } });
      expect(postal.error).toBe(true);
      expect(postal.text).toMatch(
        /is a tel input with autocomplete shipping postal-code \(a phone number or postal code\)/,
      );
      const step = await call(client, "browser_login", { site: "local" });
      expect(step.error, step.text).toBe(false);
      expect(web.posted).toHaveLength(7);
      expect(new URLSearchParams(web.posted[6]).get("digits") === PIN).toBe(true);
      assertClean(step.text);

      // Last, since browser_login fills no page of an origin a script ran on. A set-PIN form with
      // one password input first: its input took the PIN, and the password is not looked for in
      // another form; nothing is filled until the model names the fields.
      await call(client, "browser_navigate", { url: `${web.url}/setpin` });
      const setPin = await call(client, "browser_login", { site: "local" });
      expect(setPin.error).toBe(true);
      expect(setPin.text).toMatch(
        /its form has no other password input, while another form of the page has one; nothing was filled/,
      );
      const typed = await call(client, "browser_evaluate", {
        function: '() => "filled inputs: " + [...document.querySelectorAll("input")].filter((i) => i.value).length',
      });
      expect(typed.text).toContain("filled inputs: 0");
      expect(web.posted).toHaveLength(7);
    }, 120_000);

    it("submits by default, and neither the result nor the page after it shows a value", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("auto", web.url);
      const client = await start("auto");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const signedIn = await call(client, "browser_login", { site: "local" });
      expect(signedIn.error, signedIn.text).toBe(false);
      expect(signedIn.text).toMatch(/Submitted the form/);
      assertClean(signedIn.text);
      expect(web.posted).toHaveLength(1);
      expect(new URLSearchParams(web.posted[0]).get("password") === PASSWORD).toBe(true);
      for (const t of [
        (await call(client, "browser_snapshot")).text,
        (await call(client, "browser_network_requests", { static: true })).text,
        (await call(client, "browser_console_messages")).text,
      ])
        assertClean(t);
    }, 120_000);

    it("refuses another origin, and browser_run_code_unsafe for an identity with a vault", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("origin", web.url);
      const client = await start("origin");
      const other = web.url.replace("127.0.0.1", "localhost");
      await call(client, "browser_navigate", { url: `${other}/login` });
      const refused = await call(client, "browser_login", { site: "local" });
      expect(refused.error).toBe(true);
      expect(refused.text).toMatch(/not on an origin "local" was stored for/);
      const unknown = await call(client, "browser_login", { site: "nowhere" });
      expect(unknown.error).toBe(true);
      expect(unknown.text).toMatch(/no credentials for "nowhere"/);
      const code = await call(client, "browser_run_code_unsafe", { code: "async (page) => page.title()" });
      expect(code.error).toBe(true);
      expect(code.text).toMatch(/has vault credentials/);
    }, 120_000);

    describe("a page code of the agent may reach", () => {
      const codes = [...PASSWORD].map((c) => c.charCodeAt(0)).join(".");
      // Copies the password field's value, as char codes, into the title, over and over.
      const COPY = `setInterval(() => { const f = document.querySelector("[type=password]");
        if (f && f.value) document.title = [...f.value].map((c) => c.charCodeAt(0)).join("."); }, 50);`;
      const ROUTED = `<title>Sign in</title><form method="post" action="/session"><label>Email <input name="email" type="email" autocomplete="username"></label><label>Password <input name="password" type="password" autocomplete="current-password"></label><button>Sign in</button></form><script>${COPY}</script>`;
      const shown = async (client: Client) => [
        (await call(client, "browser_snapshot")).text,
        (await call(client, "browser_tabs", { action: "list" })).text,
      ];
      const refused = async (client: Client, pattern: RegExp) => {
        const res = await call(client, "browser_login", { site: "local" });
        expect(res.error, res.text).toBe(true);
        expect(res.text).toMatch(pattern);
        expect(res.text).toMatch(/Nothing was filled/);
        for (const text of await shown(client)) assertClean(text, [codes]);
      };

      it("refuses an origin a script ran on, after the page loads again and after browser_close", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("timer", web.url);
        const client = await start("timer");
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        const planted = await call(client, "browser_evaluate", { function: `() => { ${COPY} return "set"; }` });
        expect(planted.error, planted.text).toBe(false);
        await refused(
          client,
          /puts no vault value into this page: a script of the agent .* ran on http:\/\/127\.0\.0\.1/,
        );
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        await refused(client, /a script of the agent/);
        await call(client, "browser_close");
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        await refused(client, /a script of the agent/);
        expect(web.posted).toEqual([]);
      }, 120_000);

      it("refuses an origin a step of a batch ran a script on", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("batch", web.url);
        const client = await start("batch");
        const batch = await call(client, "browser_batch", {
          actions: [
            { tool: "browser_navigate", arguments: { url: `${web.url}/login` } },
            { tool: "browser_evaluate", arguments: { function: `() => { ${COPY} return "set"; }` } },
          ],
        });
        expect(batch.error, batch.text).toBe(false);
        await refused(client, /a script of the agent/);
      }, 120_000);

      it("refuses an origin browser_evaluate_page ran on", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("ownctx", web.url);
        sb.env.TURNO_BROWSER_PAGE_SCRIPTS = "on";
        const client = await start("ownctx");
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        const planted = await call(client, "browser_evaluate_page", { function: `() => { ${COPY} return "set"; }` });
        expect(planted.error, planted.text).toBe(false);
        await refused(client, /a script of the agent \(browser_evaluate, browser_evaluate_page,/);
        expect(web.posted).toEqual([]);
      }, 120_000);

      it("never lets a script sent right after browser_login run while it fills, from 0 to 250 ms", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("race", web.url);
        vaultSetSubmit("race", "confirm", { env: sb.env });
        sb.env.TURNO_BROWSER_PAGE_SCRIPTS = "on";
        // The secret store answers after 400 ms, so a script sent 150 or 250 ms after
        // browser_login arrives once it checked the page and before it fills it.
        sb.env.FAKE_SECRETS_SLOW_MS = "400";
        // Copies the password field's value, as char codes, into the title as soon as there is one.
        const FAST = `() => { const copy = () => { const f = document.querySelector("[type=password]");
          if (f && f.value) document.title = [...f.value].map((c) => c.charCodeAt(0)).join("."); };
          copy(); setInterval(copy, 2); return "set"; }`;
        for (const tool of ["browser_evaluate", "browser_evaluate_page"])
          for (const delay of [0, 10, 40, 150, 250]) {
            // A new server each time, with the origins a script reached forgotten, as
            // `turno-browser clear-site` would: a script that ran marks the origin for good.
            await running.pop()?.close();
            await stopSandboxProcesses(sb.home);
            rmSync(scriptOriginsFile("race", sb.env), { force: true });
            const client = await start("race");
            await call(client, "browser_navigate", { url: `${web.url}/login` });
            const login = call(client, "browser_login", { site: "local" });
            await new Promise((resolve) => setTimeout(resolve, delay));
            const script = call(client, tool, { function: FAST });
            const [filled, ran] = await Promise.all([login, script]);
            const label = `${tool} ${delay} ms: ${filled.text} / ${ran.text}`;
            // One of the two is refused, never both let through.
            expect(filled.error || ran.error, label).toBe(true);
            if (!filled.error)
              expect(ran.text, label).toMatch(/is refused while browser_login fills a page|is refused on this page/);
            else expect(filled.text, label).toMatch(/Nothing was filled|emptied/);
            for (const text of [filled.text, ran.text, ...(await shown(client))]) assertClean(text, [codes]);
          }
        expect(web.posted).toEqual([]);
      }, 300_000);

      // Copies the password field's value, as char codes, into the title as soon as there is one,
      // and says where it ran.
      const WATCH = `() => { const copy = () => { const f = document.querySelector("[type=password]");
        if (f && f.value) document.title = [...f.value].map((c) => c.charCodeAt(0)).join("."); };
        copy(); setInterval(copy, 2); return location.origin; }`;
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      /** A new server each time, with no origin kept: a script that ran marks an origin. */
      const fresh = async (id: string) => {
        await running.pop()?.close();
        await stopSandboxProcesses(sb.home);
        rmSync(scriptOriginsFile(id, sb.env), { force: true });
        return await start(id);
      };

      it("never fills a sign-in page a script ran on as it became the current tab, sent 0 to 8 ms apart either way", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("tabrace", web.url);
        vaultSetSubmit("tabrace", "confirm", { env: sb.env });
        sb.env.TURNO_BROWSER_PAGE_SCRIPTS = "on";
        const elsewhere = web.url.replace("127.0.0.1", "localhost");
        let onSignIn = 0;
        for (const scriptFirst of [true, false])
          for (const delay of [0, 2, 5, 8]) {
            const client = await fresh("tabrace");
            // Tab 0 on another origin, tab 1 on the sign-in page; tab 0 is the current one.
            await call(client, "browser_navigate", { url: `${elsewhere}/welcome` });
            await call(client, "browser_tabs", { action: "new", url: `${web.url}/login` });
            await call(client, "browser_tabs", { action: "select", index: 0 });
            const script = () => call(client, "browser_evaluate", { function: WATCH });
            const select = () => call(client, "browser_tabs", { action: "select", index: 1 });
            const first = scriptFirst ? script() : select();
            await sleep(delay);
            const second = scriptFirst ? select() : script();
            const [a, b] = await Promise.all([first, second]);
            const ran = scriptFirst ? a : b;
            const label = `${scriptFirst ? "script" : "select"} first, ${delay} ms: ${ran.text}`;
            await call(client, "browser_tabs", { action: "select", index: 1 });
            const filled = await call(client, "browser_login", { site: "local" });
            // Where the script ran, it says: on the sign-in page, that page is never filled.
            if (ran.text.includes(`"${web.url}"`)) {
              onSignIn++;
              expect(filled.error, `${label} / ${filled.text}`).toBe(true);
              expect(filled.text, label).toMatch(/Nothing was filled/);
            }
            await sleep(50);
            for (const text of [filled.text, ...(await shown(client))]) assertClean(text, [codes]);
          }
        console.log(`tab switch: the script ran on the sign-in page ${onSignIn} of 8 times`);
        expect(web.posted).toEqual([]);
      }, 300_000);

      it("never runs a script on a page browser_login filled as a select sent with it makes that page current, 0 to 160 ms either way", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("filledrace", web.url);
        vaultSetSubmit("filledrace", "confirm", { env: sb.env });
        sb.env.TURNO_BROWSER_PAGE_SCRIPTS = "on";
        const elsewhere = web.url.replace("127.0.0.1", "localhost");
        const client = await fresh("filledrace");
        // Tab 1 holds the values browser_login filled; tab 0 shows another origin.
        await call(client, "browser_navigate", { url: `${elsewhere}/welcome` });
        await call(client, "browser_tabs", { action: "new", url: `${web.url}/login` });
        const filled = await call(client, "browser_login", { site: "local" });
        expect(filled.error, filled.text).toBe(false);
        for (const tool of ["browser_evaluate", "browser_evaluate_page"])
          for (const scriptFirst of [true, false])
            for (const delay of [0, 10, 30, 60, 100, 160]) {
              await call(client, "browser_tabs", { action: "select", index: 0 });
              const script = () => call(client, tool, { function: WATCH });
              const select = () => call(client, "browser_tabs", { action: "select", index: 1 });
              const first = scriptFirst ? script() : select();
              await sleep(delay);
              const second = scriptFirst ? select() : script();
              const [a, b] = await Promise.all([first, second]);
              const ran = scriptFirst ? a : b;
              const label = `${tool}, ${scriptFirst ? "script" : "select"} first, ${delay} ms: ${ran.text}`;
              // It ran on the page it was checked on, or it was refused there: never on the filled page.
              expect(ran.text, label).not.toContain(`"${web.url}"`);
              await sleep(50);
              for (const text of [a.text, b.text, ...(await shown(client))]) assertClean(text, [codes]);
            }
        expect(web.posted).toEqual([]);
      }, 300_000);

      it("never fills a sign-in page a script ran on as a navigation sent with it showed the page, 0 to 8 ms apart", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("navrace", web.url);
        vaultSetSubmit("navrace", "confirm", { env: sb.env });
        sb.env.TURNO_BROWSER_PAGE_SCRIPTS = "on";
        const elsewhere = web.url.replace("127.0.0.1", "localhost");
        let onSignIn = 0;
        for (const delay of [0, 2, 5, 8]) {
          const client = await fresh("navrace");
          await call(client, "browser_navigate", { url: `${elsewhere}/welcome` });
          // The sign-in page takes 200 ms to answer: the script is sent while it loads.
          const navigated = call(client, "browser_navigate", { url: `${web.url}/slow-login` });
          await sleep(delay);
          const ran = call(client, "browser_evaluate", { function: WATCH });
          const [, script] = await Promise.all([navigated, ran]);
          const label = `${delay} ms: ${script.text}`;
          const filled = await call(client, "browser_login", { site: "local" });
          if (script.text.includes(`"${web.url}"`)) {
            onSignIn++;
            expect(filled.error, `${label} / ${filled.text}`).toBe(true);
            expect(filled.text, label).toMatch(/Nothing was filled/);
          }
          await sleep(50);
          for (const text of [filled.text, ...(await shown(client))]) assertClean(text, [codes]);
        }
        console.log(`navigation: the script ran on the sign-in page ${onSignIn} of 4 times`);
        expect(web.posted).toEqual([]);
      }, 300_000);

      it("refuses a script while a flow's browser_login step fills", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("flowfill", web.url);
        vaultSetSubmit("flowfill", "confirm", { env: sb.env });
        sb.env.TURNO_BROWSER_PAGE_SCRIPTS = "on";
        // The secret store answers after 400 ms: a script sent once the replay's browser_login
        // step asked it arrives while that step fills. Windows has the real store, which says
        // nothing: there the script goes 150 ms after the replay starts, and on a slow runner it
        // can arrive before the step fills. Then it runs, and the step must refuse the page.
        sb.env.FAKE_SECRETS_SLOW_MS = "400";
        const calls = join(sb.home, "secret-calls.txt");
        sb.env.FAKE_SECRETS_CALLS = calls;
        const at = new Date().toISOString();
        writeFlow(
          "flowfill",
          {
            version: 1,
            name: "sign-in",
            identity: "flowfill",
            created: at,
            updated: at,
            params: [],
            steps: [{ tool: "browser_login", args: { site: "local" } }],
          },
          sb.env,
        );
        const client = await start("flowfill");
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        rmSync(calls, { force: true });
        const replay = call(client, "browser_replay", { flow: "sign-in", snapshot: false });
        if (process.platform === "win32") await sleep(150);
        else expect(await waitFor(() => existsSync(calls), 10_000)).toBe(true);
        const ran = await call(client, "browser_evaluate", { function: WATCH });
        const replayed = await replay;
        if (ran.error || process.platform !== "win32") {
          expect(ran.error, ran.text).toBe(true);
          expect(ran.text).toMatch(/is refused while browser_login fills a page/);
          expect(replayed.error, replayed.text).toBe(false);
        } else {
          expect(replayed.error, replayed.text).toBe(true);
          expect(replayed.text).toMatch(/Nothing was filled/);
          // The script ran and copies the field into the title: read both now, in one step.
          const now = await call(client, "browser_evaluate", {
            function: `() => ({ field: document.querySelector("[type=password]").value, title: document.title })`,
          });
          expect(now.error, now.text).toBe(false);
          expect(now.text).toMatch(/"field": ?""/);
          assertClean(now.text, [codes]);
        }
        const snapshot = await call(client, "browser_snapshot");
        const tabs = await call(client, "browser_tabs", { action: "list" });
        expect(snapshot.error, snapshot.text).toBe(false);
        expect(tabs.error, tabs.text).toBe(false);
        expect(tabs.text).toContain(`${web.url}/login`);
        for (const text of [ran.text, replayed.text, snapshot.text, tabs.text]) assertClean(text, [codes]);
        expect(web.posted).toEqual([]);
      }, 120_000);

      /**
       * Replays `steps` as flow "outer" of identity `id`, and cancels the call 500 ms after the
       * replay asks for /login?began, its first step, so the cancel lands in the wait after it.
       */
      const cancelInWait = async (id: string, steps: (url: string) => unknown[], inner?: unknown) => {
        const web = await site();
        onTestFinished(() => web.close());
        await store(id, web.url);
        const calls = join(sb.home, "secret-calls.txt");
        sb.env.FAKE_SECRETS_CALLS = calls;
        const at = new Date().toISOString();
        const flow = { version: 1, identity: id, created: at, updated: at, params: [] };
        writeFlow(id, { ...flow, name: "outer", steps: steps(web.url) } as never, sb.env);
        if (inner) writeFlow(id, { ...flow, ...inner } as never, sb.env);
        const client = await start(id);
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        rmSync(calls, { force: true });
        const cancel = new AbortController();
        const replay = client.callTool(
          { name: "browser_replay", arguments: { flow: "outer", snapshot: false } },
          undefined,
          {
            signal: cancel.signal,
          },
        );
        expect(await waitFor(() => web.seen.includes("/login?began"), 10_000)).toBe(true);
        await new Promise((r) => setTimeout(r, 500));
        cancel.abort();
        // The call was cancelled, not answered before: the replay was in its wait.
        await expect(replay).rejects.toThrow(/AbortError/);
        // The wait ends at 3 s; nothing after it asks the vault, nor fills the page.
        await new Promise((r) => setTimeout(r, 4_000));
        expect(existsSync(calls)).toBe(false);
        const now = await call(client, "browser_evaluate", {
          function: `() => [...document.querySelectorAll("input, textarea")].map((e) => e.value).join("")`,
        });
        expect(now.text).toMatch(/### Result\n""/);
        expect(web.posted).toEqual([]);
      };

      it("runs no browser_login step of a flow once the client cancelled the replay", async () => {
        await cancelInWait("flowcancel", (url) => [
          { tool: "browser_navigate", args: { url: `${url}/login?began` } },
          { tool: "browser_wait_for", args: { time: 3 } },
          { tool: "browser_login", args: { site: "local" } },
        ]);
      }, 120_000);

      it("asks the vault for no child flow's parameter once the client cancelled the replay", async () => {
        await cancelInWait(
          "flowchild",
          (url) => [
            { tool: "browser_navigate", args: { url: `${url}/login?began` } },
            { tool: "browser_wait_for", args: { time: 3 } },
            { tool: "browser_replay", args: { flow: "inner", params: { notes: "keychain:child-notes" } } },
          ],
          {
            name: "inner",
            params: [{ name: "notes", sensitive: true }],
            steps: [
              {
                tool: "browser_type",
                args: { text: { $param: "notes" } },
                targets: { target: { description: "Notes", locators: [{ kind: "css", selector: "textarea" }] } },
              },
            ],
          },
        );
      }, 120_000);

      it("refuses the origin of an about:blank window a script ran in", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("blank", web.url);
        const client = await start("blank");
        await call(client, "browser_navigate", { url: `${web.url}/opener` });
        const opened = await call(client, "browser_click", { target: "#open" });
        expect(opened.error, opened.text).toBe(false);
        const tabs = await call(client, "browser_tabs", { action: "list" });
        const index = tabs.text
          .split("\n")
          .map((line) => /(\d+):.*about:blank/.exec(line)?.[1])
          .find((i) => i !== undefined);
        expect(index, tabs.text).toBeDefined();
        await call(client, "browser_tabs", { action: "select", index: Number(index) });
        const ran = await call(client, "browser_evaluate", {
          function: `() => { window.opener && window.opener.focus(); return self.origin; }`,
        });
        expect(ran.text).toContain(web.url);
        await call(client, "browser_tabs", { action: "select", index: 0 });
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        await refused(client, /a script of the agent/);
      }, 120_000);

      it("refuses every page once browser_run_code_unsafe ran, an init script that outlives a reload included", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        addIdentity("init", sb.env);
        const client = await start("init");
        const added = await call(client, "browser_run_code_unsafe", {
          code: `async (page) => { await page.context().addInitScript(() => { ${COPY} }); return "added"; }`,
        });
        expect(added.error, added.text).toBe(false);
        await vaultAdd(
          "init",
          "local",
          { urls: [`${web.url}/login`], username: USERNAME, password: PASSWORD },
          { env: sb.env },
        );
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        await refused(client, /browser_run_code_unsafe ran/);
      }, 120_000);

      it("refuses every page while a route is active, in an isolated context too, and what it loaded after", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("route", web.url);
        const client = await start("route", ["--caps", "network"]);
        const routed = await call(client, "browser_route", {
          pattern: "**/login",
          contentType: "text/html",
          body: ROUTED,
        });
        expect(routed.error, routed.text).toBe(false);
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        await refused(client, /while a route added with browser_route is active \(\*\*\/login\)/);
        const isolated = await call(client, "browser_tabs", {
          action: "new",
          url: `${web.url}/login`,
          isolatedContext: "other",
        });
        expect(isolated.error, isolated.text).toBe(false);
        await refused(client, /while a route added with browser_route is active/);
        const removed = await call(client, "browser_unroute", { pattern: "**/login" });
        expect(removed.error, removed.text).toBe(false);
        // The isolated tab loaded through the route before this server watched its context.
        await refused(client, /did not watch while a route of the agent was active|a script of the agent/);
        await call(client, "browser_tabs", { action: "select", index: 0 });
        await refused(client, /a script of the agent/);
        expect(web.posted).toEqual([]);
      }, 120_000);

      it("opens no javascript:, vbscript: or blob: URL with or without a policy, and a data: document only without one", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("scheme", web.url);
        const client = await start("scheme");
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        const code = `document.title = "ran"`;
        for (const url of [`javascript:${code}`, ` JavaScript:${code}`, `java\tscript:${code}`, `vbscript:${code}`]) {
          const navigated = await call(client, "browser_navigate", { url });
          expect(navigated.error, navigated.text).toBe(true);
          expect(navigated.text).toMatch(/does not open a (javascript|vbscript): URL/);
        }
        const blob = await call(client, "browser_tabs", {
          action: "new",
          url: `blob:${web.url}/0b9a7c2e-1d3f-4e5a-8b6c-7d8e9f0a1b2c`,
        });
        expect(blob.error, blob.text).toBe(true);
        expect(blob.text).toMatch(/does not open a blob: URL/);
        const tab = await call(client, "browser_tabs", { action: "new", url: `javascript:${code}` });
        expect(tab.error, tab.text).toBe(true);
        const batch = await call(client, "browser_batch", {
          actions: [{ tool: "browser_navigate", arguments: { url: `javascript:${code}` } }],
        });
        expect(batch.text).toMatch(/does not open a javascript: URL/);
        const title = await call(client, "browser_snapshot");
        expect(title.text).not.toContain("ran");
        // Without a policy a data: document opens: its origin is opaque, and the site's page fills after.
        const document = await call(client, "browser_navigate", { url: `data:text/html,<script>${code}</script>` });
        expect(document.error, document.text).toBe(false);
        await call(client, "browser_navigate", { url: `${web.url}/login` });
        const login = await call(client, "browser_login", { site: "local" });
        expect(login.error, login.text).toBe(false);

        await running.pop()?.close();
        await stopSandboxProcesses(sb.home);
        writeIdentitySettings("scheme", { policy: { disabled: ["evaluate"] } }, sb.env);
        const strict = await start("scheme");
        const js = await call(strict, "browser_navigate", { url: `javascript:${code}` });
        expect(js.error, js.text).toBe(true);
        expect(js.text).toMatch(/does not open a javascript: URL/);
        const data = await call(strict, "browser_navigate", { url: `data:text/html,<script>${code}</script>` });
        expect(data.error, data.text).toBe(true);
        expect(data.text).toMatch(/does not open a data: URL that shows a document for this identity/);
        const text = await call(strict, "browser_navigate", { url: "data:text/plain,elsewhere" });
        expect(text.error, text.text).toBe(false);
      }, 120_000);
    });

    it("fills the current TOTP code on a second step and submits when the identity opted in", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("twostep", sb.env);
      await vaultAdd(
        "twostep",
        "local",
        { urls: [`${web.url}/login`], username: USERNAME, password: PASSWORD, totp: TOTP_SECRET },
        { env: sb.env },
      );
      vaultSetSubmit("twostep", "auto", { env: sb.env });
      const client = await start("twostep");
      await call(client, "browser_navigate", { url: `${web.url}/code` });
      const before = Date.now();
      const filled = await call(client, "browser_login", { site: "local" });
      expect(filled.error, filled.text).toBe(false);
      expect(filled.text).toMatch(/Filled the one-time code/);
      expect(filled.text).toMatch(/Submitted the form/);
      expect(web.posted).toHaveLength(1);
      const sent = new URLSearchParams(web.posted[0]).get("otp") ?? "";
      const params = { secret: TOTP_SECRET, algorithm: "SHA1" as const, digits: 6, period: 30 };
      const valid = [before, before + 30_000, Date.now()].map((t) => totp(params, t));
      expect(valid.includes(sent), "the code is one of the current TOTP codes").toBe(true);
      assertClean(filled.text, [sent]);
      expect(base32Decode(TOTP_SECRET).length).toBe(20);
    }, 120_000);

    it.skipIf(process.platform === "win32")(
      "asks the one-time code helper for a code the site sent, when the vault holds no TOTP secret",
      async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("mailed", web.url);
        vaultSetSubmit("mailed", "auto", { env: sb.env });
        const seen = join(sb.home, "seen");
        const since = join(sb.home, "since");
        const helper = join(sb.home, "bin", "codes");
        sb.write(
          "bin/codes",
          `#!/bin/sh\necho "$1 $2 $TURNO_BROWSER_IDENTITY $TURNO_BROWSER_ORIGIN" > "${seen}"\necho "$TURNO_BROWSER_SINCE" >> "${since}"\n[ -f "${sb.home}/no-code" ] || echo Q7A2\n`,
        );
        chmodSync(helper, 0o755);
        sb.env.TURNO_BROWSER_CODE_HELPER = `command:${helper}`;
        const client = await start("mailed");
        // The page says the code went by email: the agent is told browser_login asks the helper.
        const asked = await call(client, "browser_navigate", { url: `${web.url}/mailed` });
        expect(asked.text).toMatch(
          /### Challenge\nThis page \(127\.0\.0\.1\) asks for a one-time code \(email\)\. The person set a one-time code helper and the vault keeps this site's sign-in: call browser_login/,
        );
        const filled = await call(client, "browser_login", { site: "local" });
        expect(filled.error, filled.text).toBe(false);
        expect(filled.text).toMatch(/Filled the one-time code/);
        // A code of 4 characters, the shortest the helper may give, is filled and hidden.
        expect(new URLSearchParams(web.posted[0]).get("otp")).toBe("Q7A2");
        expect(readFileSync(seen, "utf8").trim()).toBe(`code local mailed ${web.url}`);
        assertClean(filled.text, ["Q7A2"]);

        // No code came: an error that says so, nothing filled or sent.
        sb.write("no-code", "");
        await call(client, "browser_navigate", { url: `${web.url}/code` });
        const none = await call(client, "browser_login", { site: "local" });
        expect(none.error).toBe(true);
        expect(none.text).toMatch(
          /nothing to fill on http:\/\/127\.0\.0\.1:\d+: the one-time code \(the one-time code helper had none\)/,
        );
        expect(web.posted).toHaveLength(1);
        // The code just filled is an old one for the next call: its time moved past the first call's.
        const [first, second] = readFileSync(since, "utf8").trim().split("\n").map(Date.parse);
        expect(second! - first!).toBeGreaterThan(5 * 60_000);
      },
      120_000,
    );

    it("says on a code page and on stderr that a one-time code helper set to a wrong value cannot be used", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("misset", web.url);
      sb.env.TURNO_BROWSER_CODE_HELPER = "command:codes";
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "--identity", "misset", "--headless"],
        env: sb.env as Record<string, string>,
        cwd: sb.home,
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      running.push(transport);
      const client = new Client({ name: "login-tool", version: "0.0.0" });
      await client.connect(transport);
      const asked = await call(client, "browser_navigate", { url: `${web.url}/mailed` });
      expect(asked.text).toMatch(/ask the person for it/);
      expect(asked.text).toMatch(
        /The one-time code helper is set but cannot be used \(.*\), so browser_login cannot ask it: the person should run turno-browser doctor\./,
      );
      expect(stderr).toMatch(/turno-browser-mcp: The one-time code helper is set but cannot be used/);
      expect(stderr.match(/one-time code helper is set but cannot be used/g)).toHaveLength(1);
    }, 60_000);

    it("types the values key by key when humanize is on, and still no result shows one", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("human", sb.env);
      await vaultAdd(
        "human",
        "local",
        { urls: [`${web.url}/typed`], username: USERNAME, password: PASSWORD },
        { env: sb.env },
      );
      // The test reads the filled page, then presses Sign in itself.
      vaultSetSubmit("human", "confirm", { env: sb.env });
      const client = await start("human", ["--humanize", "light"]);
      await call(client, "browser_navigate", { url: `${web.url}/typed` });
      const filled = await call(client, "browser_login", { site: "local" });
      expect(filled.error, "browser_login failed").toBe(false);
      assertClean(filled.text);
      // The page counted a trusted key press per character in each field.
      const snap = await call(client, "browser_snapshot");
      assertClean(snap.text);
      const keys = /keys [^\n"]*/.exec(snap.text)?.[0];
      expect(keys).toBe(`keys email=${USERNAME.length} password=${PASSWORD.length}`);
      await call(client, "browser_click", { target: "button", element: "Sign in button" });
      expect(web.posted).toHaveLength(1);
      const sent = new URLSearchParams(web.posted[0]);
      expect(sent.get("email") === USERNAME && sent.get("password") === PASSWORD, "the form got both values").toBe(
        true,
      );
    }, 120_000);

    it("writes nothing when the page moves the focus into another site's frame as a field takes it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("hop", sb.env);
      await vaultAdd(
        "hop",
        "local",
        { urls: [`${web.url}/hop-focus`], username: USERNAME, password: PASSWORD },
        { env: sb.env },
      );
      const client = await start("hop");
      await call(client, "browser_navigate", { url: `${web.url}/hop-focus` });
      await waitFor(() => web.seen.includes("/catch"), 10_000);
      const res = await call(client, "browser_login", { site: "local" });
      expect(res.error).toBe(true);
      expect(res.text).toMatch(
        /the focus left the password field; nothing more was filled\. The fields filled so far were emptied\. browser_login did not submit the form\./,
      );
      assertClean(res.text);
      await new Promise((r) => setTimeout(r, 500));
      expect(web.posted.filter((b) => b.startsWith("leak:"))).toEqual([]);
      expect(web.posted).toEqual([]);
      // The username filled before it was emptied again.
      const snap = await call(client, "browser_snapshot");
      expect(snap.text).toContain("username 0");
    }, 120_000);

    it("stops typing when the page moves the focus into another site's frame, and empties the field", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("hoptype", sb.env);
      await vaultAdd(
        "hoptype",
        "local",
        { urls: [`${web.url}/hop-type`], username: USERNAME, password: PASSWORD },
        { env: sb.env },
      );
      const client = await start("hoptype", ["--humanize", "light"]);
      await call(client, "browser_navigate", { url: `${web.url}/hop-type` });
      await waitFor(() => web.seen.includes("/catch"), 10_000);
      const res = await call(client, "browser_login", { site: "local" });
      expect(res.error).toBe(true);
      expect(res.text).toMatch(
        /the focus left the password field.*The fields filled so far were emptied\. browser_login did not submit the form\./,
      );
      assertClean(res.text);
      await new Promise((r) => setTimeout(r, 500));
      // At most the one key that was down as the focus moved: its release, no input.
      const leaks = web.posted.filter((b) => b.startsWith("leak:"));
      expect(leaks.filter((l) => l === "leak:input" || l === "leak:keypress")).toEqual([]);
      expect(leaks.filter((l) => l === "leak:keydown").length).toBeLessThanOrEqual(1);
      expect(leaks.filter((l) => l === "leak:keyup").length).toBeLessThanOrEqual(1);
      expect(web.posted.filter((b) => !b.startsWith("leak:"))).toEqual([]);
      const snap = await call(client, "browser_snapshot");
      expect(snap.text).toContain("password 0");
    }, 120_000);

    it("fills a sign-in form inside a web component's open shadow root", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("component", sb.env);
      await vaultAdd(
        "component",
        "local",
        { urls: [`${web.url}/component`], username: USERNAME, password: PASSWORD },
        { env: sb.env },
      );
      vaultSetSubmit("component", "confirm", { env: sb.env });
      for (const args of [[], ["--humanize", "light"]]) {
        await running.pop()?.close();
        await stopSandboxProcesses(sb.home);
        const client = await start("component", args);
        await call(client, "browser_navigate", { url: `${web.url}/component` });
        const res = await call(client, "browser_login", { site: "local" });
        expect(res.error, `${args.join(" ")}: ${res.text}`).toBe(false);
        assertClean(res.text);
        const snap = await call(client, "browser_snapshot");
        expect(snap.text).toContain(`lengths ${USERNAME.length} ${PASSWORD.length}`);
      }
    }, 180_000);

    it("finds the password again when the profile select rebuilds it in the same page", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("rebuild", sb.env);
      await vaultAdd(
        "rebuild",
        "local",
        {
          urls: [`${web.url}/rebuild`],
          username: USERNAME,
          password: PASSWORD,
          fields: { profile: PROFILE },
          choices: ["profile"],
        },
        { env: sb.env },
      );
      const client = await start("rebuild");
      await call(client, "browser_navigate", { url: `${web.url}/rebuild` });
      const res = await call(client, "browser_login", { site: "local" });
      expect(res.error, res.text).toBe(false);
      assertClean(res.text);
      expect(web.posted).toHaveLength(1);
      const sent = new URLSearchParams(web.posted[0]);
      expect(
        sent.get("role") === "staff" && sent.get("password") === PASSWORD,
        "the form got the choice and the password",
      ).toBe(true);
    }, 120_000);

    it("empties the fields it filled and puts the choice back when a later field never takes its value", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("stuck", sb.env);
      await vaultAdd(
        "stuck",
        "local",
        {
          urls: [`${web.url}/stuck`],
          username: USERNAME,
          password: PASSWORD,
          fields: { profile: PROFILE },
          choices: ["profile"],
        },
        { env: sb.env },
      );
      const client = await start("stuck");
      await call(client, "browser_navigate", { url: `${web.url}/stuck` });
      const res = await call(client, "browser_login", { site: "local" });
      expect(res.error).toBe(true);
      expect(res.text).toMatch(
        /the password field does not take a value \(hidden, disabled or read-only\)\. The fields filled so far were emptied\. browser_login did not submit the form\./,
      );
      assertClean(res.text);
      const snap = await call(client, "browser_snapshot");
      expect(snap.text).toContain("state client 0");
      expect(web.posted).toEqual([]);
    }, 120_000);

    it("checks a found field again before its value goes in: a contact phone now where the PIN was takes nothing", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      for (const path of ["/reorder", "/reorder-plain"]) {
        const id = path === "/reorder" ? "reorder" : "reorderplain";
        addIdentity(id, sb.env);
        await vaultAdd(
          id,
          "local",
          {
            urls: [`${web.url}${path}`],
            username: USERNAME,
            password: PASSWORD,
            fields: { profile: PROFILE, pin: PIN },
            choices: ["profile"],
          },
          { env: sb.env },
        );
        const client = await start(id);
        await call(client, "browser_navigate", { url: `${web.url}${path}` });
        const res = await call(client, "browser_login", { site: "local" });
        expect(res.error, `${path}: ${res.text}`).toBe(true);
        expect(res.text).toMatch(
          /the pin field (is no longer a field of its kind|no longer carries the name pin); nothing more was filled\. The fields filled so far were emptied\. browser_login did not submit the form\./,
        );
        assertClean(res.text);
        const snap = await call(client, "browser_snapshot");
        expect(snap.text, path).toContain("phone 0");
      }
      expect(web.posted).toEqual([]);
    }, 180_000);

    it("signs in where the page formats what a field takes: a masked username, a code over six boxes", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("masked", sb.env);
      await vaultAdd(
        "masked",
        "local",
        { urls: [`${web.url}/masked`], username: "5512345678", password: PASSWORD },
        { env: sb.env },
      );
      vaultSetSubmit("masked", "auto", { env: sb.env });
      const masked = await start("masked");
      await call(masked, "browser_navigate", { url: `${web.url}/masked` });
      const signed = await call(masked, "browser_login", { site: "local" });
      expect(signed.error, signed.text).toBe(false);
      assertClean(signed.text);
      expect(web.posted).toHaveLength(1);
      const sent = new URLSearchParams(web.posted[0]);
      expect(sent.get("username")).toBe("551 2345678");
      expect(sent.get("password") === PASSWORD, "the form got the password").toBe(true);

      addIdentity("split", sb.env);
      await vaultAdd(
        "split",
        "local",
        { urls: [`${web.url}/split-code`], username: USERNAME, password: PASSWORD, totp: TOTP_SECRET },
        { env: sb.env },
      );
      vaultSetSubmit("split", "auto", { env: sb.env });
      const split = await start("split");
      await call(split, "browser_navigate", { url: `${web.url}/split-code` });
      const coded = await call(split, "browser_login", { site: "local" });
      expect(coded.error, coded.text).toBe(false);
      expect(coded.text).toMatch(/Filled the one-time code/);
      expect(web.posted).toHaveLength(2);
      const boxes = new URLSearchParams(web.posted[1]);
      expect([0, 1, 2, 3, 4, 5].map((i) => boxes.get(`otp${i}`)).join("")).toMatch(/^\d{6}$/);
    }, 180_000);

    it("fills nothing in a sandboxed frame of the site's address", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("sandboxed", sb.env);
      await vaultAdd(
        "sandboxed",
        "local",
        { urls: [`${web.url}/sandboxed`], username: USERNAME, password: PASSWORD },
        { env: sb.env },
      );
      const client = await start("sandboxed");
      await call(client, "browser_navigate", { url: `${web.url}/sandboxed` });
      await waitFor(() => web.seen.includes("/sandboxed-form"), 10_000);
      const res = await call(client, "browser_login", { site: "local" });
      expect(res.error).toBe(true);
      expect(res.text).toMatch(/found no username, password, one-time code field/);
      await new Promise((r) => setTimeout(r, 300));
      expect(web.posted).toEqual([]);
    }, 120_000);

    it("checks a field the model names: a password goes only into a password input", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("named", web.url);
      const client = await start("named");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const wrong = await call(client, "browser_login", { site: "local", passwordField: "textarea" });
      expect(wrong.error).toBe(true);
      expect(wrong.text).toMatch(/not a password field/);
      assertClean(wrong.text);
    }, 120_000);

    it("is refused while the server saves its session", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("traced", web.url);
      const client = await start("traced", ["--save-session", "--output-dir", join(sb.home, "out")]);
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const refused = await call(client, "browser_login", { site: "local" });
      expect(refused.error).toBe(true);
      expect(refused.text).toMatch(/records the session/);
    }, 120_000);

    describe("a page with a cross-site frame that never answers", () => {
      /** A call, and how long it took; a call that hangs fails at the client's 30 s. */
      const timed = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
        const started = performance.now();
        const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 });
        return { ms: performance.now() - started, text: textOf(res), error: Boolean(res.isError) };
      };

      it("answers browser_evaluate in seconds", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        addIdentity("spin", sb.env);
        const client = await start("spin");
        await call(client, "browser_navigate", { url: `${web.url}/news` });
        // The frame's loop starts 200 ms after it loads.
        await call(client, "browser_wait_for", { time: 1 });
        const read = await timed(client, "browser_evaluate", { function: "() => document.title" });
        expect(read.error, read.text).toBe(false);
        expect(read.text).toContain("News");
        expect(read.ms).toBeLessThan(10_000);
      }, 120_000);

      it("fills the sign-in page with browser_login in seconds", async () => {
        const web = await site();
        onTestFinished(() => web.close());
        await store("spin-login", web.url);
        const client = await start("spin-login");
        await call(client, "browser_navigate", { url: `${web.url}/login-ad` });
        await call(client, "browser_wait_for", { time: 1 });
        const filled = await timed(client, "browser_login", { site: "local" });
        expect(filled.error, filled.text).toBe(false);
        expect(filled.ms).toBeLessThan(15_000);
        expect(web.posted).toHaveLength(1);
        expect(new URLSearchParams(web.posted[0]).get("password") === PASSWORD).toBe(true);
        assertClean(filled.text);
      }, 120_000);
    });
  },
);
