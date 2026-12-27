import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { OPENING_UNCOUNTED_MS, callTimeoutMs } from "../src/call-watchdog.js";
import { addIdentity } from "../src/identities.js";
import { flowPath } from "../src/flows.js";
import { liveLink } from "../src/live-client.js";
import { readChallenges } from "../src/reputation.js";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * Sensitive fields and credentials against a real Google Chrome, through the server dist/ the
 * global setup builds: a password or one-time code the person typed never comes back in a
 * snapshot, a result or a file the server writes; the agent cannot type one; network output
 * keeps the names of credentials and drops their values; a challenge page is pointed out.
 * Secret values are compared, never printed.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

const PERSON_PASSWORD = "Pers0n typed&<pw>";
const PERSON_CODE = "482913";
const DIGITS = "731";
const BEARER = "bearer-0123456789abcdef";
const API_KEY = "apikey-0123456789abcdef";
const QUERY_TOKEN = "querytoken-0123456789";
const BODY_PASSWORD = "BodyPa55word-0123";
const ACCESS_TOKEN = "accesstoken-0123456789";
const REFRESH_TOKEN = "refreshtoken-0123456789";
const OAUTH_CODE = "oauthcode-0123456789";
const CLIENT_SECRET = "clientsecret-0123456789";
const SECRETS = [
  PERSON_PASSWORD,
  PERSON_CODE,
  DIGITS,
  BEARER,
  API_KEY,
  QUERY_TOKEN,
  BODY_PASSWORD,
  ACCESS_TOKEN,
  REFRESH_TOKEN,
  OAUTH_CODE,
  CLIENT_SECRET,
];
/** A text with every secret value of this file taken out, so a printed text never shows one. */
const masked = (text: string) => SECRETS.reduce((t, v) => t.replaceAll(v, "<secret>"), text);

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
  started.length = 0;
});
afterEach(async ({ task }) => {
  // Before anything closes: closing a transport settles its waiting calls ("Connection closed"),
  // and vitest's own "Test timed out", which names no call, has already set the state.
  if (task.result?.state === "fail") console.error(stillWaiting());
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

/**
 * A sign-in form. With `?person=1` the page fills the password, the one-time code and the
 * three code digits as soon as it loads: the values a person types while the agent waits
 * (the agent itself cannot type them).
 */
const LOGIN = `<title>Sign in</title><h1>Sign in</h1>
  <form method="post" action="/session">
    <label>User <input name="user" autocomplete="username"></label>
    <label>Password <input id="pw" name="password" type="password" autocomplete="current-password"></label>
    <label>Code <input id="code" name="code" autocomplete="one-time-code"></label>
    <label>Named code <input name="otp"></label>
    <label>Digit 1 <input name="otp-1" maxlength="1"></label>
    <label>Digit 2 <input name="otp-2" maxlength="1"></label>
    <label>Digit 3 <input name="otp-3" maxlength="1"></label>
    <button>Sign in</button>
  </form>
  <button id="other" onclick="this.textContent = 'Shown'">Show</button>
  <script>
    if (location.search.includes("person=1")) {
      document.getElementById("pw").value = ${JSON.stringify(PERSON_PASSWORD)};
      document.getElementById("code").value = ${JSON.stringify(PERSON_CODE)};
      ${JSON.stringify(DIGITS)}.split("").forEach((d, i) => { document.getElementsByName("otp-" + (i + 1))[0].value = d; });
    }
  </script>`;

/** A page whose button calls an API with credentials in a header, the query and both bodies. */
const API = `<title>API</title><button onclick="go()">Load</button><p id="out"></p>
  <script>
    async function go() {
      await fetch("/api/data?access_token=${QUERY_TOKEN}&page=2", {
        method: "POST",
        headers: { Authorization: "Bearer ${BEARER}", "X-Api-Key": "${API_KEY}", "Content-Type": "application/json" },
        body: JSON.stringify({ password: "${BODY_PASSWORD}", name: "ada" }),
      });
      await fetch("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=${OAUTH_CODE}&client_secret=${CLIENT_SECRET}",
      });
      document.getElementById("out").textContent = "loaded";
    }
  </script>`;

const CHALLENGE = readFileSync(join(pkg, "test", "fixtures", "challenge.html"), "utf8");
/** The step after the password: a code sent by email, typed into six boxes. */
const MFA = readFileSync(join(pkg, "test", "fixtures", "challenges", "es-code-email.html"), "utf8");

interface Web {
  url: string;
  posted: string[];
  close(): Promise<void>;
}

const bodyOf = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
    });
    req.on("end", () => resolve(b));
  });

async function web(): Promise<Web> {
  const posted: string[] = [];
  const server: Server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "POST") posted.push(await bodyOf(req));
    if (path.startsWith("/api/") || path === "/oauth/token") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, token_type: "Bearer", user: "ada" }),
      );
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (path === "/session") {
      const code = new URLSearchParams(posted.at(-1)).get("code")?.replace(/\D/g, "");
      res.end(`<title>Welcome</title><h1>Signed in</h1><output>${code ?? ""}</output>`);
    } else if (path === "/login") res.end(LOGIN);
    else if (path === "/mixed")
      res.end(LOGIN + readFileSync(join(pkg, "test", "fixtures", "mixed-code-fields.html"), "utf8"));
    else if (path === "/segmented") {
      const fixture = readFileSync(join(pkg, "test", "fixtures", "segmented-code.html"), "utf8");
      res.end(fixture.replace("__FIXTURE_CODE__", PERSON_CODE));
    } else if (path === "/api") res.end(API);
    else if (path === "/checkout")
      res.end(
        `<title>Checkout</title><h2>Order summary</h2><p>Total $95.50</p><button onclick="document.title='Ordered'">Place order</button>`,
      );
    else if (path === "/challenge") res.end(CHALLENGE);
    else if (path === "/mfa") res.end(MFA);
    else res.end("<title>Plain</title><p>Nothing here</p>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, posted, close: () => new Promise((r) => server.close(() => r())) };
}

/** A server the running test started: its identity, its calls still waiting, its last stderr. */
interface Started {
  id: string;
  waiting: Set<{ name: string; began: number }>;
  said: () => string;
}
const started: Started[] = [];
const serverOf = new WeakMap<Client, Started>();

/** One block for a failed test: each server's calls still waiting and what it last wrote. */
function stillWaiting(): string {
  const now = Date.now();
  const servers = started.map((s) => {
    const calls = [...s.waiting].map((c) => `${c.name} (${now - c.began} ms)`).join(", ") || "none";
    return `"${s.id}": calls still waiting: ${calls}\nits stderr:\n${s.said()}`;
  });
  return `sensitive-chrome, the failed test's servers:\n${servers.join("\n\n") || "none started"}`;
}

async function start(id: string, typeCodes = false, blocked = false, consent = false): Promise<Client> {
  addIdentity(id, sb.env);
  if (consent) writeIdentitySettings(id, { consent: "full" }, sb.env);
  if (typeCodes) writeIdentitySettings(id, { typeCodes }, sb.env);
  if (blocked) writeIdentitySettings(id, { policy: { disabled: ["type_codes"] } }, sb.env);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  // The server's last words, for a call that gets no answer. Reading them also drains the pipe,
  // which nothing read before: a full pipe could hold the server's writes to it. Masked before
  // the cut, so no part of a value is left at the window's edge.
  let said = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    said = masked(said + chunk.toString()).slice(-4_000);
  });
  const client = new Client({ name: "sensitive-chrome", version: "0.0.0" });
  const server: Started = { id, waiting: new Set(), said: () => said };
  started.push(server);
  serverOf.set(client, server);
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  // Past the server's own answer: the sandbox's call limit, plus what a first call's opening may
  // leave uncounted. The SDK's 60 s would give up first and say only "Request timed out". A pace
  // hold could push it to 115 s, but start() writes no pace, and without one nothing is paced.
  const answerBy = callTimeoutMs(sb.env) + OPENING_UNCOUNTED_MS + 2_000;
  const server = serverOf.get(client);
  const pending = { name, began: Date.now() };
  server?.waiting.add(pending);
  const res = await client
    .callTool({ name, arguments: args }, undefined, { timeout: answerBy })
    .catch((error: Error) => {
      throw new Error(
        `${name} got no answer after ${Date.now() - pending.began} ms: ${error.message}\n${server?.said()}`,
      );
    })
    .finally(() => server?.waiting.delete(pending));
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

async function timeline(id: string): Promise<string> {
  const link = new URL(await liveLink(id, sb.env));
  const signedIn = await fetch(link, { redirect: "manual" });
  expect(signedIn.status).toBe(303);
  const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
  const response = await fetch(new URL("/events", link), { headers: { cookie }, signal: AbortSignal.timeout(5_000) });
  expect(response.status).toBe(200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  try {
    while (!/event: steps\ndata: .*\n\n/.test(text)) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Live view closed before sending steps");
      text += chunk.value;
    }
    return /^event: steps\ndata: (.*)$/m.exec(text)![1]!;
  } finally {
    await reader.cancel();
  }
}

function ref(snapshot: string, role: string, name: string): string {
  const m = new RegExp(`${role} "${name}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snapshot);
  if (!m) throw new Error(`no ${role} "${name}" in the snapshot`);
  return m[1]!;
}

/**
 * A text without what the run itself writes into it (the test server's address, a flow's times),
 * whose digits can hold a short code by chance.
 */
function ownText(text: string, site: string): string {
  const flow = text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  if (flow) for (const key of ["created", "updated"]) delete flow[key];
  return (flow ? JSON.stringify(flow) : text).replaceAll(site, "<site>");
}

/** How many of the secret values a text holds, as typed or URL encoded. Never shows them. */
function leaks(text: string, values: string[]): number {
  return values.filter(
    (v) =>
      text.includes(v) ||
      text.includes(encodeURIComponent(v)) ||
      text.includes(new URLSearchParams({ v }).toString().slice(2)),
  ).length;
}

/** Every file the server wrote in the workspace (snapshots, console logs, saved results). */
function workspaceText(dir: string): string {
  if (!existsSync(dir)) return "";
  let out = "";
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    out += statSync(p).isDirectory() ? workspaceText(p) : readFileSync(p, "utf8");
  }
  return out;
}

describe.skipIf(reason !== undefined)(
  reason ? `sensitive fields on real Chrome (skipped: ${reason})` : "sensitive fields on real Chrome",
  () => {
    // Four servers, each with its own Chrome: on slow runners it has passed at 29.9 s of the default 30 s.
    it("masks a four-character code typed in one call and keeps code values out of flows", async () => {
      const site = await web();
      onTestFinished(() => site.close());
      const client = await start("work", true);
      await call(client, "browser_navigate", { url: `${site.url}/mixed` });
      const code = { name: "Named code", type: "textbox", target: "[name=otp]", value: DIGITS };
      const fullCode = "6409";
      for (const target of ["#pw", "#field-name", "#password", "#field-autocomplete"]) {
        const fields = [code, { name: "Password", type: "textbox", target, value: PERSON_PASSWORD }];
        const mixed = await call(client, "browser_fill_form", { fields });
        expect(mixed.error && mixed.text.includes("that field takes a password")).toBe(true);
      }
      expect((await call(client, "browser_record", { action: "start", name: "codes" })).error).toBe(false);
      expect((await call(client, "browser_type", { target: "#code", text: fullCode })).error).toBe(false);
      expect((await call(client, "browser_fill_form", { fields: [code] })).error).toBe(false);
      await call(client, "browser_click", { target: code.target });
      expect((await call(client, "browser_press_key", { key: "8" })).error).toBe(false);
      const snap = await call(client, "browser_snapshot");
      expect(snap.text.match(/textbox "(?:Code|Named code)" .*: \[sensitive field\]/g)).toHaveLength(2);
      expect((await call(client, "browser_record", { action: "stop" })).error).toBe(false);
      const flow = readFileSync(flowPath("work", "codes", sb.env), "utf8");
      expect(leaks(ownText(flow, site.url), [fullCode, DIGITS])).toBe(0);
      expect(JSON.parse(flow).steps.map((step: { tool: string }) => step.tool)).toEqual(["browser_click"]);
      await call(client, "browser_click", { target: ref(snap.text, "button", "Sign in") });
      const posted = new URLSearchParams(site.posted[0]);
      expect(
        posted.get("code") === fullCode && posted.get("otp") === `${DIGITS}8` && posted.get("password") === "",
      ).toBe(true);
      const read = await call(client, "browser_evaluate", {
        function: "() => document.querySelector('output').textContent",
      });
      expect(!read.error && read.text.includes("[sensitive field]")).toBe(true);
      expect(leaks(ownText(snap.text + read.text, site.url), [fullCode, `${DIGITS}8`])).toBe(0);
      const restricted = await start("restricted", true, true);
      await call(restricted, "browser_navigate", { url: `${site.url}/mixed` });
      const typed = await call(restricted, "browser_type", { target: "#field-name", text: PERSON_CODE });
      expect(typed.error && typed.text.includes("that field takes a one-time code")).toBe(true);
      expect((await call(restricted, "browser_type", { target: "#field-card", text: PERSON_CODE })).error).toBe(false);
      // Consent alone turns code typing on, and a password field still refuses.
      const consented = await start("consented", false, false, true);
      await call(consented, "browser_navigate", { url: `${site.url}/mixed` });
      expect((await call(consented, "browser_type", { target: "#code", text: PERSON_CODE })).error).toBe(false);
      const pw = await call(consented, "browser_type", { target: "#pw", text: PERSON_PASSWORD });
      expect(pw.error && pw.text.includes("that field takes a password")).toBe(true);
      // The server keeps the consent it started with: removing it from the file meanwhile does not
      // hand the last click back until the next start. Without consent, the click is the person's.
      const buyer = await start("buyer", false, false, true);
      writeIdentitySettings("buyer", { consent: null }, sb.env);
      await call(buyer, "browser_navigate", { url: `${site.url}/checkout` });
      const order = await call(buyer, "browser_click", { target: "button", element: "Place order" });
      expect(order.error, order.text).toBe(false);
      await call(restricted, "browser_navigate", { url: `${site.url}/checkout` });
      const held = await call(restricted, "browser_click", { target: "button", element: "Place order" });
      expect(held.text).toMatch(/This click would buy/);
    }, 60_000);

    it("masks a segmented code in the final key result and live timeline", async () => {
      const site = await web();
      onTestFinished(() => site.close());
      const client = await start("segmented", true);
      await call(client, "browser_navigate", { url: `${site.url}/segmented` });
      expect((await call(client, "browser_click", { target: "#first [name=otp-1]" })).error).toBe(false);
      let final = "";
      for (const key of PERSON_CODE) {
        const result = await call(client, "browser_press_key", { key });
        expect(result.error).toBe(false);
        final = result.text;
      }
      await call(client, "browser_click", { target: "#echo", element: `Entered ${PERSON_CODE}` });
      const snapshot = await call(client, "browser_snapshot");
      const steps = await timeline("segmented");
      expect(steps.match(/"tool":"browser_press_key"/g)).toHaveLength(6);
      expect(leaks(final + snapshot.text + steps, [PERSON_CODE])).toBe(0);
      expect(snapshot.text.includes("Entered [sensitive field]") && steps.includes("Entered [sensitive field]")).toBe(
        true,
      );
    });

    it("masks only complete codes in DOM order within the same form", async () => {
      const site = await web();
      onTestFinished(() => site.close());
      const client = await start("segmented", true);
      await call(client, "browser_navigate", { url: `${site.url}/segmented` });
      const fill = async (form: string, order: number[]) => {
        for (const i of order) {
          const target = `#${form} [name=otp-${i + 1}]`;
          expect((await call(client, "browser_type", { target, text: PERSON_CODE[i] })).error).toBe(false);
        }
      };
      await fill("first", [0, 1, 2, 3]);
      const partial = (await call(client, "browser_snapshot")).text;
      await fill("second", [4, 5]);
      await call(client, "browser_click", { target: "#replace" });
      await fill("first", [4, 5]);
      const separate = (await call(client, "browser_snapshot")).text;
      await fill("first", [3, 0, 2, 1]);
      const complete = (await call(client, "browser_snapshot")).text;
      const digit = { name: "Digit", type: "textbox" };
      const fields = [...PERSON_CODE].map((value, i) => ({ ...digit, target: `#second [name=otp-${6 - i}]`, value }));
      const batch = await call(client, "browser_fill_form", { fields });
      const batchText = batch.text + (await call(client, "browser_snapshot")).text;
      expect({
        batchMasked: !batch.error && batchText.includes("Second entry [sensitive field]"),
        prefixVisible: partial.includes(`Reference ${PERSON_CODE.slice(0, 4)}`),
        formsKeptSeparate: separate.includes(`Reference ${PERSON_CODE}`),
        completeMasked: complete.includes("Entered [sensitive field]") && leaks(complete, [PERSON_CODE]) === 0,
      }).toEqual({ batchMasked: true, prefixVisible: true, formsKeptSeparate: true, completeMasked: true });
    });

    it("never shows a password or one-time code the person typed, and refuses the agent's typing into one", async () => {
      const site = await web();
      onTestFinished(() => site.close());
      const client = await start("work");
      await call(client, "browser_navigate", { url: `${site.url}/login` });
      const form = (await call(client, "browser_snapshot")).text;
      const value = async (selector: string) =>
        (
          await call(client, "browser_evaluate", {
            function: `() => JSON.stringify(document.querySelector('${selector}').value)`,
          })
        ).text;

      const typed = await call(client, "browser_type", {
        target: ref(form, "textbox", "Password"),
        element: "Password",
        text: "agent-guess-123",
      });
      expect(typed.error).toBe(true);
      expect(typed.text).toContain("browser_type was refused: that field takes a password");
      expect(typed.text).toContain("browser_request_human");
      expect(typed.text).toContain("browser_login");
      expect(await value("#pw")).toContain('\\"\\"');

      const filled = await call(client, "browser_fill_form", {
        fields: [
          { name: "User", type: "textbox", target: ref(form, "textbox", "User"), value: "ada" },
          { name: "Password", type: "textbox", target: ref(form, "textbox", "Password"), value: "agent-guess-123" },
        ],
      });
      expect(filled.error).toBe(true);
      expect(filled.text).toContain("browser_fill_form was refused: that field takes a password");
      // The whole call is refused: not even the user name went in.
      expect(await value("[name=user]")).toContain('\\"\\"');

      const code = await call(client, "browser_type", { target: ref(form, "textbox", "Code"), text: "123456" });
      expect(code.error).toBe(true);
      expect(code.text).toContain("that field takes a one-time code");
      const digit = await call(client, "browser_type", { target: ref(form, "textbox", "Digit 1"), text: "1" });
      expect(digit.error).toBe(true);
      expect(digit.text).toContain("that field takes a one-time code");

      // Key presses into the focused password field are refused too; Tab is not typing.
      await call(client, "browser_click", { target: ref(form, "textbox", "Password"), element: "Password" });
      const key = await call(client, "browser_press_key", { key: "x" });
      expect(key.error).toBe(true);
      expect(key.text).toContain("browser_press_key was refused");
      expect((await call(client, "browser_press_key", { key: "Tab" })).error).toBe(false);

      // Everything else is typed as before.
      const user = await call(client, "browser_type", { target: ref(form, "textbox", "User"), text: "ada" });
      expect(user.error, user.text).toBe(false);
      expect(await value("[name=user]")).toContain('\\"ada\\"');
      expect(await value("#pw")).toContain('\\"\\"');

      // The person types them (the page fills them as it loads): no result shows them.
      await call(client, "browser_navigate", { url: `${site.url}/login?person=1` });

      const snap = await call(client, "browser_snapshot");
      expect(snap.error, snap.text).toBe(false);
      expect(leaks(snap.text, [PERSON_PASSWORD, PERSON_CODE]), "typed value in the snapshot").toBe(0);
      expect(snap.text).toMatch(/textbox "Password" \[ref=(?:f\d+)?e\d+\]: \[sensitive field\]/);
      expect(snap.text).toMatch(/textbox "Code" \[ref=(?:f\d+)?e\d+\]: \[sensitive field\]/);
      // One digit per box is too short to redact by value; the snapshot masks each box.
      for (const n of [1, 2, 3])
        expect(snap.text).toMatch(new RegExp(`textbox "Digit ${n}" \\[ref=(?:f\\d+)?e\\d+\\]: \\[sensitive field\\]`));
      expect(snap.text).toMatch(/textbox "User" \[ref=(?:f\d+)?e\d+\]\n/);

      const json = await call(client, "browser_snapshot", { _meta: { json: true } });
      expect(json.error, json.text).toBe(false);
      expect(leaks(json.text, [PERSON_PASSWORD, PERSON_CODE]), "typed value in the JSON snapshot").toBe(0);
      expect(json.text).toContain("[sensitive field]");

      // An action writes its snapshot to a file in the workspace: that file is masked too.
      const shown = await call(client, "browser_click", { target: ref(snap.text, "button", "Show"), element: "Show" });
      expect(shown.error, shown.text).toBe(false);
      const files = workspaceText(join(sb.home, ".playwright-mcp"));
      expect(files).toContain("[sensitive field]");
      expect(leaks(files, [PERSON_PASSWORD, PERSON_CODE]), "typed value in a workspace file").toBe(0);

      // A script that reads the field back gets the placeholder.
      const read = await call(client, "browser_evaluate", { function: "() => document.getElementById('pw').value" });
      expect(read.error, read.text).toBe(false);
      expect(leaks(read.text, [PERSON_PASSWORD]), "typed value in an evaluate result").toBe(0);
      expect(read.text).toContain("[sensitive field]");

      // Submitted, the form body holds it: the request shows neither the value nor the code.
      const signedIn = await call(client, "browser_click", {
        target: ref(snap.text, "button", "Sign in"),
        element: "Sign in",
      });
      expect(signedIn.error, signedIn.text).toBe(false);
      expect(site.posted).toHaveLength(1);
      expect(new URLSearchParams(site.posted[0]).get("password") === PERSON_PASSWORD).toBe(true);
      const list = await call(client, "browser_network_requests", { static: true });
      const index = /^(\d+)\. \[POST\] [^\n]*\/session/m.exec(list.text)?.[1];
      expect(index, list.text).toBeDefined();
      const body = await call(client, "browser_network_request", { index: Number(index), part: "request-body" });
      expect(body.error, body.text).toBe(false);
      expect(leaks(body.text, [PERSON_PASSWORD, PERSON_CODE]), "typed value in the request body").toBe(0);
      expect(body.text).toContain("user=");
    }, 90_000);

    it("keeps the names of credentials in network output and drops their values, and points out a challenge page", async () => {
      const site = await web();
      onTestFinished(() => site.close());
      const client = await start("work");
      const opened = await call(client, "browser_navigate", { url: `${site.url}/api` });
      expect(opened.text).not.toContain("### Challenge");
      const snap = (await call(client, "browser_snapshot")).text;
      await call(client, "browser_click", { target: ref(snap, "button", "Load"), element: "Load" });
      await call(client, "browser_wait_for", { text: "loaded" });
      const secrets = [
        BEARER,
        API_KEY,
        QUERY_TOKEN,
        BODY_PASSWORD,
        ACCESS_TOKEN,
        REFRESH_TOKEN,
        OAUTH_CODE,
        CLIENT_SECRET,
      ];

      const list = await call(client, "browser_network_requests");
      expect(list.error, list.text).toBe(false);
      expect(leaks(list.text, secrets), "credential in the request list").toBe(0);
      expect(list.text).toMatch(/\/api\/data\?access_token=\[redacted\]&page=2/);
      const api = Number(/^(\d+)\. \[POST\] [^\n]*\/api\/data/m.exec(list.text)?.[1]);
      const oauth = Number(/^(\d+)\. \[POST\] [^\n]*\/oauth\/token/m.exec(list.text)?.[1]);

      const details = await call(client, "browser_network_request", { index: api });
      expect(leaks(details.text, secrets), "credential in the request details").toBe(0);
      expect(details.text).toContain("authorization: Bearer [redacted]");
      expect(details.text).toContain("x-api-key: [redacted]");
      expect(details.text).toContain("content-type: application/json");

      const parts = [
        await call(client, "browser_network_request", { index: api, part: "request-body" }),
        await call(client, "browser_network_request", { index: api, part: "response-body" }),
        await call(client, "browser_network_request", { index: oauth, part: "request-body" }),
        await call(client, "browser_network_request", { index: api, part: "request-headers" }),
      ];
      for (const p of parts) expect(leaks(p.text, secrets), "credential in a request part").toBe(0);
      expect(parts[0]!.text).toContain('"password":"[redacted]"');
      expect(parts[0]!.text).toContain('"name":"ada"');
      expect(parts[1]!.text).toContain('"access_token":"[redacted]"');
      expect(parts[1]!.text).toContain('"token_type":"Bearer"');
      expect(parts[2]!.text).toContain("grant_type=authorization_code&code=[redacted]&client_secret=[redacted]");

      const json = await call(client, "browser_network_request", { index: api, _meta: { json: true } });
      expect(leaks(json.text, secrets), "credential in JSON mode").toBe(0);
      expect(json.text).toContain("authorization: Bearer [redacted]");

      // Saved to a file in the workspace, the same output is redacted the same way.
      const saved = await call(client, "browser_network_request", {
        index: oauth,
        part: "response-body",
        filename: "oauth-response.json",
      });
      expect(saved.error, saved.text).toBe(false);
      const file = readFileSync(join(sb.home, "oauth-response.json"), "utf8");
      expect(leaks(file, secrets), "credential in the saved file").toBe(0);
      expect(file).toContain('"refresh_token":"[redacted]"');

      // A result that ends on a challenge page says so, on every visit.
      const challenged = await call(client, "browser_navigate", { url: `${site.url}/challenge` });
      expect(challenged.error, challenged.text).toBe(false);
      expect(challenged.text).toMatch(
        /### Challenge\nThis page \(127\.0\.0\.1\) shows a captcha\. No captcha solver key is configured, so a person should handle it/,
      );
      expect(challenged.text).toContain("browser_request_human");
      expect((await call(client, "browser_snapshot")).text).not.toContain("### Challenge");

      // Again within a minute: the log counts it once, the agent hears it every time.
      const again = await call(client, "browser_navigate", { url: `${site.url}/challenge`, _meta: { json: true } });
      expect(JSON.parse(again.text).turno.challenge).toMatch(/shows a captcha/);
      expect(readChallenges("work", sb.env).map((e) => [e.site, e.kind])).toEqual([["127.0.0.1", "captcha"]]);

      // A sign-in that asks for a one-time code: the agent hears who has it, and the log stays as it was.
      const code = await call(client, "browser_navigate", { url: `${site.url}/mfa` });
      expect(code.text).toMatch(
        /### Challenge\nThis page \(127\.0\.0\.1\) asks for a one-time code \(email\)\. Only the account's owner has it: ask the person for it/,
      );
      expect(code.text).toContain("never type a guessed code");
      expect(readChallenges("work", sb.env)).toHaveLength(1);
    }, 90_000);
  },
);
