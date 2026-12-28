import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { scriptOriginsFile } from "../src/agent-code.js";
import { actionCachePath } from "../src/fingerprint.js";
import { flowsDir, listFlows, readFlow, writeFlow } from "../src/flows.js";
import { addIdentity } from "../src/identities.js";
import { liveTeach } from "../src/live-client.js";
import { listRecordings, recordingsDir, tracesTmpDir, zipTexts } from "../src/recordings.js";
import { SESSION_META_KEY } from "../src/session.js";
import { writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
import { type FakeSecretStore, fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * Record and replay against a real Google Chrome, through the server dist/ that the global
 * setup builds once, with a fake `security`/`secret-tool` on the sandbox PATH (never a real
 * Keychain) and a throwaway profile. Secret values are compared, never printed.
 *
 * Each test starts Chrome once or twice (the first also replays from the command line's path,
 * a second server and Chrome) and takes 5 to 9 seconds alone. Next to the other Chrome suites
 * of a full run it takes several times that, so the tests get the 120 s the other real-Chrome
 * suites have instead of the 30 s default.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

const EMAIL = "alice.flow@example.com";
const PASSWORD = 'Fl0w pass&<"word">';
const PASSWORD_2 = "Second-Pa55word!";
const VAULT_PASSWORD = "Vault Pa55 w0rd&<secret>";

let sb: Sandbox;
let store: FakeSecretStore;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
  store = fakeSecretStore(sb);
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

async function start(id: string, flags: string[] = [], sample?: () => string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless", ...flags],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client(
    { name: "record-replay", version: "0.0.0" },
    { capabilities: sample ? { sampling: {} } : {} },
  );
  if (sample)
    client.setRequestHandler(CreateMessageRequestSchema, async () => ({
      role: "assistant",
      model: "test-client-model",
      content: { type: "text", text: sample() },
    }));
  await client.connect(transport);
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  session?: string,
): Promise<{ text: string; error: boolean }> {
  const res = await client.callTool({
    name,
    arguments: args,
    ...(session ? { _meta: { [SESSION_META_KEY]: session } } : {}),
  });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

function ref(snapshot: string, role: string, name: string): string {
  const m = new RegExp(`${role} "${name}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snapshot);
  if (!m) throw new Error(`no ${role} "${name}" in the snapshot`);
  return m[1]!;
}

/** Count, never show, the secret values found in a text. */
function leaks(text: string, values: string[]): number {
  return values.filter(
    (v) =>
      text.includes(v) ||
      text.includes(encodeURIComponent(v)) ||
      text.includes(new URLSearchParams({ v }).toString().slice(2)),
  ).length;
}

/**
 * The identity's flows as text once its own recording (`auto-*`) has landed: that flow is written
 * after each call's result, and browser_flows waits for those writes. Its steps are `tools`, so a
 * scan of a folder the last write has not reached yet fails.
 */
async function flowsText(client: Client, id: string, tools: string[]): Promise<string> {
  expect((await call(client, "browser_flows")).error).toBe(false);
  const auto = listFlows(id, sb.env).filter((f) => f.auto);
  expect(auto.map((f) => f.name)).toEqual([expect.stringMatching(/^auto-/)]);
  expect(readFlow(id, auto[0]!.name, sb.env).steps.map((st) => st.tool)).toEqual(tools);
  return allText(flowsDir(id, sb.env));
}

/** Every file under a folder, as text, zips unpacked. */
function allText(dir: string): string {
  if (!existsSync(dir)) return "";
  let out = "";
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out += allText(p);
    else {
      const buf = readFileSync(p);
      out += buf.toString("utf8");
      if (name.endsWith(".zip")) for (const t of zipTexts(buf)) out += t.text;
    }
  }
  return out;
}

type Variant = "normal" | "moved" | "renamed" | "swapped" | "reveal";

/** A sign-in page whose markup a test can change between runs; `posted` keeps form bodies. */
async function site(): Promise<{
  url: string;
  posted: string[];
  changes: string[];
  variant: { v: Variant };
  close(): Promise<void>;
}> {
  const posted: string[] = [];
  const changes: string[] = [];
  const variant = { v: "normal" as Variant };
  const login = () => {
    const button =
      variant.v === "swapped"
        ? `<button id="go">Delete account</button>`
        : variant.v === "renamed"
          ? `<button id="other">Log in</button>`
          : variant.v === "moved"
            ? `<div class="wrap"><span>Help</span><button id="submit-2">Sign in</button></div>`
            : variant.v === "reveal"
              ? `<button type="button" onclick="document.querySelector('input[name=password]').type = 'text'">Show password</button><button id="go">Sign in</button>`
              : `<button id="go">Sign in</button>`;
    return `<title>Sign in</title><h1>Sign in</h1>
      <form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        ${button}
      </form>`;
  };
  const server: Server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.method === "POST") {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        posted.push(body);
        const email = new URLSearchParams(body).get("email") ?? "";
        res.end(
          `<title>Welcome</title><h1>Signed in</h1><button id="account">Account ${email.replace(/[<&]/g, "")}</button><a href='/login'>again</a>`,
        );
      });
      return;
    }
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/logout" || path === "/delete") changes.push(path);
    res.end(path === "/login" || /^\/(pages|area)\//.test(path) ? login() : "<title>404</title>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    posted,
    changes,
    variant,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

describe.skipIf(reason !== undefined)(
  reason ? `record and replay on real Chrome (skipped: ${reason})` : "record and replay on real Chrome",
  () => {
    it.each([true, false])(
      "checks saved flow targets with verification set to %s",
      async (enabled) => {
        const web = await site();
        onTestFinished(() => web.close());
        addIdentity("verify", sb.env);
        const client = await start("verify", enabled ? ["--verify-flows", "on"] : []);
        expect((await call(client, "browser_record", { action: "start", name: "check" })).error).toBe(false);
        expect((await call(client, "browser_navigate", { url: `${web.url}/login` })).error).toBe(false);
        const snapshot = (await call(client, "browser_snapshot")).text;
        const target = ref(snapshot, "button", "Sign in");
        expect((await call(client, "browser_read", { target })).error).toBe(false);
        expect((await call(client, "browser_click", { element: "Sign in", target })).error).toBe(false);
        expect(web.posted).toHaveLength(1);
        web.variant.v = "renamed";
        const saved = await call(client, "browser_record", { action: "stop" });
        expect(saved.error).toBe(false);
        expect(readFlow("verify", "check", sb.env).steps.map((step) => step.tool)).toEqual([
          "browser_navigate",
          "browser_click",
        ]);
        expect(web.posted).toHaveLength(1);
        if (enabled) {
          expect(saved.text).toContain("Step 1 (browser_navigate): verified");
          expect(saved.text).toMatch(/Read check \d+ \(browser_read\): missing/);
          expect(saved.text).toContain("Step 2 (browser_click): unverified");
        } else expect(saved.text).not.toContain("Read-only verification");
        console.log(
          `flow saved, verification ${enabled ? "on: 1 missing read target, 1 skipped action" : "off: no report"}; 0 additional posts`,
        );
      },
      60_000,
    );

    it("checks a recorded extraction once with the client's sampling model", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("verify", sb.env);
      writeIdentitySettings("verify", { act: {} }, sb.env);
      let samples = 0;
      const client = await start("verify", ["--verify-flows", "on"], () =>
        JSON.stringify({ data: ++samples === 1 ? { heading: "Sign in" } : null }),
      );
      expect((await call(client, "browser_record", { action: "start", name: "extract-check" })).error).toBe(false);
      expect((await call(client, "browser_navigate", { url: `${web.url}/login` })).error).toBe(false);
      expect((await call(client, "browser_extract", { instruction: "read the heading" })).error).toBe(false);
      const saved = await call(client, "browser_record", { action: "stop" });
      expect(saved.error).toBe(false);
      expect(saved.text).toMatch(/Read check \d+ \(browser_extract\): missing/);
      expect(samples).toBe(2);
      expect(readFlow("verify", "extract-check", sb.env).steps.map((step) => step.tool)).toEqual(["browser_navigate"]);
      console.log("extraction verified: 1 additional sample, 1 missing result");
    }, 60_000);

    it("skips other recorded addresses when verifying a saved flow", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("verify", sb.env);
      const client = await start("verify", ["--verify-flows", "on"]);
      expect((await call(client, "browser_record", { action: "start", name: "addresses" })).error).toBe(false);
      for (const path of ["/login", "/logout", "/delete"])
        expect((await call(client, "browser_navigate", { url: `${web.url}${path}` })).error).toBe(false);
      expect(web.changes).toEqual(["/logout", "/delete"]);
      const saved = await call(client, "browser_record", { action: "stop" });
      expect(saved.error).toBe(false);
      expect(saved.text.match(/Not checked: navigation\./g)).toHaveLength(2);
      expect(web.changes).toEqual(["/logout", "/delete"]);
      console.log("2 recorded destinations skipped, 0 additional requests to those destinations");
    }, 60_000);

    it("attaches verification to teach status after saving a flow", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("verify", sb.env);
      const client = await start("verify", ["--verify-flows", "on", "--live"]);
      const url = `${web.url}/login`;
      expect((await call(client, "browser_navigate", { url })).error).toBe(false);
      await liveTeach("verify", "start", sb.env, { name: "taught-check", url });
      const saved = await liveTeach("verify", "save", sb.env);
      expect(saved).toMatchObject({ phase: "saved", name: "taught-check" });
      await expect
        .poll(() => liveTeach("verify", "state", sb.env), { timeout: 15_000 })
        .toMatchObject({
          phase: "saved",
          name: "taught-check",
          verification: [{ number: 1, tool: "browser_navigate", status: "verified" }],
        });
      expect(readFlow("verify", "taught-check", sb.env).steps).toHaveLength(1);
      expect(web.posted).toHaveLength(0);
      console.log("taught flow saved: 1 verified navigation, 0 posts");
    }, 60_000);

    it("records a sign-in without its password, replays it from the secret store when the page changed, and reports a step it cannot find", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("flows", sb.env);
      const client = await start("flows");
      expect((await call(client, "browser_record", { action: "start", name: "sign-in" })).error).toBe(false);
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const snap = (await call(client, "browser_snapshot")).text;
      await call(client, "browser_type", { element: "Email", target: ref(snap, "textbox", "Email"), text: EMAIL });
      // The agent never types a password: the call is refused, and the flow does not keep it.
      const typed = await call(client, "browser_type", {
        element: "Password",
        target: ref(snap, "textbox", "Password"),
        text: PASSWORD,
      });
      expect(typed.error).toBe(true);
      expect(typed.text).toContain("browser_type was refused: that field takes a password");
      const clicked = await call(client, "browser_click", {
        element: "Sign in button",
        target: ref(snap, "button", "Sign in"),
      });
      expect(clicked.error, clicked.text).toBe(false);
      const stopped = await call(client, "browser_record", { action: "stop" });
      expect(stopped.error, stopped.text).toBe(false);
      expect(stopped.text).toMatch(/Saved flow "sign-in" with 3 steps/);
      expect(web.posted).toHaveLength(1);

      const file = readFileSync(join(flowsDir("flows", sb.env), "sign-in.json"), "utf8");
      expect(leaks(file, [PASSWORD]), "password in the flow file").toBe(0);
      // A flow written by hand (or by an older turno-browser) types a sensitive parameter.
      const recorded = readFlow("flows", "sign-in", sb.env);
      writeFlow(
        "flows",
        {
          ...recorded,
          params: [...recorded.params, { name: "password", sensitive: true, description: "Password" }],
          steps: [
            recorded.steps[0]!,
            recorded.steps[1]!,
            {
              tool: "browser_type",
              args: { text: { $param: "password" } },
              targets: {
                target: {
                  description: "Password",
                  locators: [{ kind: "role", selector: 'internal:role=textbox[name="Password"s]' }],
                },
              },
            },
            recorded.steps[2]!,
          ],
        },
        sb.env,
      );
      const flow = readFlow("flows", "sign-in", sb.env);
      expect(flow.params.map((p) => [p.name, p.sensitive, p.default])).toEqual([
        ["email", false, EMAIL],
        ["password", true, undefined],
      ]);
      expect(flow.steps[3]!.targets!.target!.locators.map((l) => l.kind)).toEqual(["generated", "role", "text", "css"]);

      const missing = await call(client, "browser_replay", { flow: "sign-in" });
      expect(missing.error).toBe(true);
      expect(missing.text).toMatch(/Nothing ran: flow "sign-in" needs "password" \(sensitive\)/);

      // Passed in plain, the password would come from the agent: the replay stops at that step.
      const plain = await call(client, "browser_replay", { flow: "sign-in", params: { password: PASSWORD_2 } });
      expect(plain.error).toBe(true);
      expect(plain.text).toMatch(
        /Step 3 of 4 \(browser_type Password with \{password\}\) failed: browser_type was refused/,
      );
      expect(leaks(plain.text, [PASSWORD_2]), "parameter in the result").toBe(0);
      expect(web.posted).toHaveLength(1);

      // The button moved and lost its id: the CSS path fails, role and name still find it.
      store.write("flow-password", PASSWORD_2);
      web.variant.v = "moved";
      const replayed = await call(client, "browser_replay", {
        flow: "sign-in",
        params: { password: "keychain:flow-password" },
      });
      expect(replayed.error, replayed.text).toBe(false);
      expect(replayed.text).toMatch(/4\. browser_click Sign in button: ok \(found by (generated|role), same element\)/);
      expect(leaks(replayed.text, [PASSWORD_2]), "parameter in the result").toBe(0);
      expect(web.posted).toHaveLength(2);
      expect(new URLSearchParams(web.posted[1]).get("password") === PASSWORD_2).toBe(true);
      expect(new URLSearchParams(web.posted[1]).get("email")).toBe(EMAIL);

      // Renamed: nothing fits, and the report says what was tried and where to go on.
      web.variant.v = "renamed";
      const failed = await call(client, "browser_replay", {
        flow: "sign-in",
        params: { password: "keychain:flow-password" },
        wait: 1,
      });
      expect(failed.error).toBe(true);
      expect(failed.text).toMatch(
        /Step 4 of 4 \(browser_click Sign in button\) failed: no locator of "Sign in button"/,
      );
      expect(failed.text).toMatch(/- role internal:role=button\[name="Sign in"s\]: no element/);
      expect(failed.text).toMatch(/- css css=#go: no element/);
      expect(failed.text).toMatch(/It was the last step: do it yourself/);
      expect(failed.text).toMatch(/button "Log in"/); // the fresh snapshot
      expect(web.posted).toHaveLength(2);

      // Another button took the old one's id: the CSS path finds it, and it is not the recorded
      // element, so neither the replay nor the same selector from the agent clicks it.
      web.variant.v = "swapped";
      const swapped = await call(client, "browser_replay", {
        flow: "sign-in",
        params: { password: "keychain:flow-password" },
        wait: 1,
      });
      expect(swapped.error).toBe(true);
      expect(swapped.text).toMatch(
        /Step 4 of 4 \(browser_click Sign in button\) failed: The element css css=#go finds now is not the one this action was recorded on: its name is "Delete account", not "Sign in"/,
      );
      const repeated = await call(client, "browser_click", { target: "#go" });
      expect(repeated.error).toBe(true);
      expect(repeated.text).toMatch(/The element #go finds now is not the one this action was recorded on/);
      expect(web.posted).toHaveLength(2);

      // After a script of the agent ran on the site, a value from the secret store is not typed there.
      web.variant.v = "normal";
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const ran = await call(client, "browser_evaluate", { function: "() => document.title" });
      expect(ran.error, ran.text).toBe(false);
      const reached = await call(client, "browser_replay", {
        flow: "sign-in",
        params: { password: "keychain:flow-password" },
      });
      expect(reached.error).toBe(true);
      expect(reached.text).toMatch(/with a value from the secret store puts no vault value into this page/);
      expect(web.posted).toHaveLength(2);

      const listed = await call(client, "browser_flows");
      expect(listed.text).toMatch(
        /- sign-in: 4 steps, starts at http:\/\/127\.0\.0\.1:\d+\/login; params email, password \(sensitive, required\)/,
      );
      await client.close();

      // The same flow from the command line's path, the password read from the secret store.
      web.variant.v = "normal";
      const { replayFlow } = (await import(join(pkg, "dist", "replay.js"))) as typeof import("../src/replay.js");
      const replay = () =>
        replayFlow("flows", "sign-in", {
          params: { password: "keychain:flow-password" },
          headless: true,
          env: sb.env,
        });
      // The identity keeps the origin the script reached: a later run refuses it too, until the
      // site's data is cleared.
      const kept = await replay();
      expect(kept.ok, kept.text).toBe(false);
      expect(kept.text).toMatch(/in this server or an earlier one of this identity/);
      expect(web.posted).toHaveLength(2);
      const { clearSiteData } = (await import(
        join(pkg, "dist", "site-data.js")
      )) as typeof import("../src/site-data.js");
      await clearSiteData("flows", [web.url], sb.env);
      const cli = await replay();
      expect(cli.ok, cli.text).toBe(true);
      expect(leaks(cli.text, [PASSWORD_2])).toBe(0);
      expect(new URLSearchParams(web.posted[2]).get("password") === PASSWORD_2).toBe(true);
    }, 120_000);

    it("holds a page a flow typed a value from the secret store into, any field, with nothing recording", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("typed", sb.env);
      // With the live view off and nothing recorded, only the replay holds the page.
      writeIdentitySettings(
        "typed",
        { live: { enabled: false }, record: { traces: false, screenshots: false } },
        sb.env,
      );
      store.write("flow-password", PASSWORD_2);
      const at = new Date().toISOString();
      writeFlow(
        "typed",
        {
          version: 1,
          name: "password",
          identity: "typed",
          created: at,
          updated: at,
          params: [{ name: "password", sensitive: true, description: "Password" }],
          // Into a field that is not password-like, which nothing else holds.
          steps: [
            {
              tool: "browser_type",
              args: { text: { $param: "password" } },
              targets: {
                target: {
                  description: "Email",
                  locators: [{ kind: "role", selector: 'internal:role=textbox[name="Email"s]' }],
                },
              },
            },
          ],
        },
        sb.env,
      );
      const client = await start("typed");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const replayed = await call(client, "browser_replay", {
        flow: "password",
        params: { password: "keychain:flow-password" },
      });
      expect(replayed.error, replayed.text).toBe(false);
      const read = await call(client, "browser_evaluate", {
        function: "() => document.querySelector('[name=email]').value",
      });
      expect(read.error, read.text).toBe(true);
      expect(read.text).toMatch(/browser_evaluate is refused on this page: it holds values browser_login filled/);
      expect(leaks(read.text, [PASSWORD_2])).toBe(0);
      expect(web.posted).toEqual([]);
    }, 120_000);

    it("types a value from the secret store only into the page it holds, with a tab select sent alongside, 0 to 160 ms", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("pinned", sb.env);
      // With the live view off and nothing recorded, only the replay holds the page.
      writeIdentitySettings(
        "pinned",
        { live: { enabled: false }, record: { traces: false, screenshots: false } },
        sb.env,
      );
      store.write("flow-password", PASSWORD_2);
      const at = new Date().toISOString();
      writeFlow(
        "pinned",
        {
          version: 1,
          name: "password",
          identity: "pinned",
          created: at,
          updated: at,
          params: [{ name: "password", sensitive: true, description: "Password" }],
          steps: [
            {
              tool: "browser_type",
              args: { text: { $param: "password" } },
              targets: {
                target: {
                  description: "Email",
                  locators: [{ kind: "role", selector: 'internal:role=textbox[name="Email"s]' }],
                },
              },
            },
          ],
        },
        sb.env,
      );
      const codes = [...PASSWORD_2].map((c) => c.charCodeAt(0)).join(".");
      const READ = "() => [...document.querySelector('[name=email]').value].map((c) => c.charCodeAt(0)).join('.')";
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const elsewhere = web.url.replace("127.0.0.1", "localhost");
      let notTyped = 0;
      for (const delay of [0, 10, 30, 60, 100, 160])
        for (let round = 0; round < 3; round++) {
          // A new server each time, with no origin kept: a script that ran on an origin keeps the
          // value out of it.
          for (const t of running.splice(0)) await t.close().catch(() => {});
          await stopSandboxProcesses(sb.home);
          rmSync(scriptOriginsFile("pinned", sb.env), { force: true });
          const client = await start("pinned");
          // The sign-in page in two tabs, on two origins; tab 0 is the current one.
          await call(client, "browser_navigate", { url: `${web.url}/login` });
          await call(client, "browser_tabs", { action: "new", url: `${elsewhere}/login` });
          await call(client, "browser_tabs", { action: "select", index: 0 });
          const replay = call(client, "browser_replay", {
            flow: "password",
            params: { password: "keychain:flow-password" },
          });
          await sleep(delay);
          const selected = call(client, "browser_tabs", { action: "select", index: 1 });
          const [replayed, select] = await Promise.all([replay, selected]);
          const label = `${delay} ms, round ${round}: ${replayed.text}`;
          if (replayed.error) {
            expect(replayed.text, label).toMatch(/did not go ahead|Nothing was done/);
            notTyped++;
          }
          // Then a script reads the field of each tab, one at a time: where the value is, the page is held.
          for (const index of [0, 1]) {
            await call(client, "browser_tabs", { action: "select", index });
            const read = await call(client, "browser_evaluate", { function: READ });
            expect(read.text.includes(codes), `${label} / tab ${index}`).toBe(false);
          }
          for (const text of [replayed.text, select.text]) expect(leaks(text, [PASSWORD_2]), label).toBe(0);
        }
      console.log(`tab select with a replay: the step did not type ${notTyped} of 18 times`);
      expect(web.posted).toEqual([]);
    }, 600_000);

    it("keeps vault values and passwords out of traces, screenshots and flows of an identity that records", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("rec", sb.env);
      // One session, so browser_close ends the recording; the agent presses Sign in itself.
      writeIdentitySettings(
        "rec",
        { record: { flows: true, traces: true, screenshots: true }, sharing: "session" },
        sb.env,
      );
      await vaultAdd(
        "rec",
        "local",
        { urls: [`${web.url}/login`], username: EMAIL, password: VAULT_PASSWORD },
        { env: sb.env },
      );
      vaultSetSubmit("rec", "confirm", { env: sb.env });
      // The form shows the vault password only after a click on "Show password".
      web.variant.v = "reveal";
      const client = await start("rec");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const filled = await call(client, "browser_login", { site: "local" });
      expect(filled.error, filled.text).toBe(false);
      const snap = (await call(client, "browser_snapshot")).text;
      const shown = await call(client, "browser_click", {
        element: "Show password",
        target: ref(snap, "button", "Show password"),
      });
      expect(shown.error, shown.text).toBe(false);
      const clicked = await call(client, "browser_click", {
        element: "Sign in",
        target: ref(snap, "button", "Sign in"),
      });
      expect(clicked.error, clicked.text).toBe(false);
      // The signed-in page shows the vault username in a button the agent clicks.
      const welcome = (await call(client, "browser_snapshot")).text;
      // The result shows it redacted; the click works by ref all the same.
      const account = /button "Account \[vault: local username\]" \[ref=((?:f\d+)?e\d+)\]/.exec(welcome)?.[1];
      expect(account, welcome).toBeDefined();
      expect((await call(client, "browser_click", { target: account! })).error).toBe(false);
      // A password the person types is kept out the same way (the agent's own typing is refused).
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const again = (await call(client, "browser_snapshot")).text;
      const refused = await call(client, "browser_type", { target: ref(again, "textbox", "Password"), text: PASSWORD });
      expect(refused.error).toBe(true);
      await call(client, "browser_evaluate", {
        function: `() => { const pw = document.querySelector("input[type=password]"); pw.value = ${JSON.stringify(PASSWORD)}; pw.focus(); }`,
      });
      await call(client, "browser_hover", { target: ref(again, "button", "Sign in") });
      await call(client, "browser_press_key", { key: "Enter" });
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      await call(client, "browser_close");
      expect(await waitFor(() => listRecordings("rec", sb.env)[0]?.ended !== undefined, 15_000)).toBe(true);

      expect(new URLSearchParams(web.posted[0]).get("password") === VAULT_PASSWORD).toBe(true);
      expect(new URLSearchParams(web.posted[1]).get("password") === PASSWORD).toBe(true);
      const [rec] = listRecordings("rec", sb.env);
      // The trace before the vault fill is kept; the one that saw the person's password is deleted.
      expect(rec!.traces.length).toBeGreaterThanOrEqual(1);
      expect(rec!.discarded).toBeGreaterThanOrEqual(1);
      expect(rec!.screenshots).toBeGreaterThan(0);
      const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8")) as {
        steps: { n: number; tool: string; element?: string; screenshot?: string; note?: string }[];
      };
      const login = index.steps.find((s) => s.tool === "browser_login");
      expect(login?.screenshot).toBeUndefined();
      // The click that showed the vault password on the held page has no shot, in the index or on disk.
      const reveal = index.steps.find((s) => s.tool === "browser_click" && s.element === "Show password");
      expect(reveal?.note).toMatch(/no screenshot: the page holds vault or sensitive values/);
      expect(reveal?.screenshot).toBeUndefined();
      const prefix = `${String(reveal!.n).padStart(3, "0")}-`;
      expect(readdirSync(join(rec!.dir, "steps")).filter((f) => f.startsWith(prefix))).toEqual([]);
      // The refused call is no step of the recording.
      expect(index.steps.find((s) => s.tool === "browser_type")).toBeUndefined();

      const cache = readFileSync(actionCachePath("rec", sb.env), "utf8");
      expect(cache).toContain("Account [vault: local username]");
      expect(leaks(cache, [VAULT_PASSWORD, PASSWORD, EMAIL]), "vault values in the action cache").toBe(0);
      const recorded =
        allText(recordingsDir("rec", sb.env)) +
        (await flowsText(client, "rec", [
          "browser_navigate",
          "browser_login",
          "browser_click",
          "browser_click",
          "browser_click",
          "browser_navigate",
          "browser_hover",
          "browser_press_key",
          "browser_navigate",
        ]));
      expect(leaks(recorded, [VAULT_PASSWORD, PASSWORD]), "secrets in recordings or flows").toBe(0);
      expect(recorded).not.toContain(EMAIL); // the vault username was in the form only
      expect(existsSync(tracesTmpDir("rec", sb.env))).toBe(false);
      expect(existsSync(join(sb.home, ".playwright-mcp", "traces"))).toBe(false);

      const [auto] = listFlows("rec", sb.env);
      const steps = readFlow("rec", auto!.name, sb.env).steps;
      expect(steps.find((s) => s.tool === "browser_login")?.args).toEqual({ site: "local", method: "password" });
      expect(steps.some((s) => s.tool === "browser_type")).toBe(false);
      await client.close();
    }, 120_000);

    it("saves a path segment masked only by its shape as it is, so a later server replays it, and keeps a random token's mark", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("shapes", sb.env);
      const client = await start("shapes");
      expect((await call(client, "browser_record", { action: "start", name: "shapes" })).error).toBe(false);
      const slug = `${web.url}/payments/accept-a-payment-now`;
      const flag = `${web.url}/flags/ENABLE_NEW_CHECKOUT`;
      const token = "Zt4kQ9wLr2Xm8Vb3Nc7Jd5Hs";
      for (const url of [slug, flag, `${web.url}/area/${token}`]) {
        const res = await call(client, "browser_navigate", { url });
        expect(res.error, res.text).toBe(false);
        // The agent reads every one of them masked.
        expect(res.text).not.toContain(url);
      }
      const stopped = await call(client, "browser_record", { action: "stop" });
      expect(stopped.error, stopped.text).toBe(false);
      const flow = readFlow("shapes", "shapes", sb.env);
      expect(flow.steps.map((st) => st.args.url)).toEqual([
        slug,
        flag,
        expect.stringMatching(new RegExp(`^${web.url}/area/\\[masked:[\\w-]+\\]$`)),
      ]);
      expect(
        await flowsText(client, "shapes", ["browser_navigate", "browser_navigate", "browser_navigate"]),
      ).not.toContain(token);
      await client.close();

      // A later server never gave the token's mark: it opens the two pages and stops at the token's step.
      const later = await start("shapes");
      const replayed = await call(later, "browser_replay", { flow: "shapes" });
      expect(replayed.text).toMatch(/Step 3 of 3 \(browser_navigate[^\n]*\) failed/);
      expect(replayed.text).toMatch(/^1\. browser_navigate[^\n]*: ok/m);
      expect(replayed.text).toMatch(/^2\. browser_navigate[^\n]*: ok/m);
      expect((await call(later, "browser_snapshot")).text).toMatch(/\/flags\/\[masked:/);
      await later.close();
    }, 120_000);

    it("replays a step taken on a page whose path is masked only by its shape, in the same server and a later one", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("slugs", sb.env);
      const client = await start("slugs");
      const page = `${web.url}/pages/accept-a-payment-now`;
      expect((await call(client, "browser_record", { action: "start", name: "slug-page" })).error).toBe(false);
      expect((await call(client, "browser_navigate", { url: page })).error).toBe(false);
      const snap = (await call(client, "browser_snapshot")).text;
      const typed = await call(client, "browser_type", { target: ref(snap, "textbox", "Email"), text: EMAIL });
      expect(typed.error, typed.text).toBe(false);
      expect((await call(client, "browser_record", { action: "stop" })).error).toBe(false);
      const flow = readFlow("slugs", "slug-page", sb.env);
      expect(flow.steps[1]!.targets?.target?.fingerprint?.url).toBe(page);
      const again = await call(client, "browser_replay", { flow: "slug-page", params: { email: "bob@example.com" } });
      expect(again.error, again.text).toBe(false);
      await client.close();

      const later = await start("slugs");
      const replayed = await call(later, "browser_replay", { flow: "slug-page", params: { email: "bob@example.com" } });
      expect(replayed.error, replayed.text).toBe(false);
      expect((await call(later, "browser_snapshot")).text).toMatch(/textbox "Email"[^\n]*: bob@example\.com/);
      await later.close();
    }, 120_000);

    it("replays a step on a page whose address holds a masked value, in the same server and a later one", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("learned", sb.env);
      const client = await start("learned");
      // A slug after a link secret's segment: masked and learned, so its mark stays in the flow.
      const page = `${web.url}/pages/share/quarterly-report-draft`;
      expect((await call(client, "browser_navigate", { url: page })).error).toBe(false);
      expect((await call(client, "browser_record", { action: "start", name: "learned-page" })).error).toBe(false);
      const snap = (await call(client, "browser_snapshot")).text;
      const typed = await call(client, "browser_type", { target: ref(snap, "textbox", "Email"), text: EMAIL });
      expect(typed.error, typed.text).toBe(false);
      expect((await call(client, "browser_record", { action: "stop" })).error).toBe(false);
      const [step] = readFlow("learned", "learned-page", sb.env).steps;
      expect(step!.targets?.target?.fingerprint?.url).toMatch(/\/pages\/share\/\[masked:[\w-]+\]$/);
      const again = await call(client, "browser_replay", {
        flow: "learned-page",
        params: { email: "bob@example.com" },
      });
      expect(again.error, again.text).toBe(false);
      await client.close();

      // A later server gives the value another mark: the page still matches.
      const later = await start("learned");
      expect((await call(later, "browser_navigate", { url: page })).error).toBe(false);
      const replayed = await call(later, "browser_replay", {
        flow: "learned-page",
        params: { email: "carol@example.com" },
      });
      expect(replayed.error, replayed.text).toBe(false);
      expect((await call(later, "browser_snapshot")).text).toMatch(/textbox "Email"[^\n]*: carol@example\.com/);
      await later.close();
    }, 120_000);

    it("saves a mark for a random token in the page address of a step, and a later server still matches the page", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("tokens", sb.env);
      const client = await start("tokens");
      const token = "Zt4kQ9wLr2Xm8Vb3Nc7Jd5Hs";
      const page = `${web.url}/area/${token}`;
      expect((await call(client, "browser_navigate", { url: page })).error).toBe(false);
      expect((await call(client, "browser_record", { action: "start", name: "token-page" })).error).toBe(false);
      const snap = (await call(client, "browser_snapshot")).text;
      const typed = await call(client, "browser_type", { target: ref(snap, "textbox", "Email"), text: EMAIL });
      expect(typed.error, typed.text).toBe(false);
      expect((await call(client, "browser_record", { action: "stop" })).error).toBe(false);
      const [step] = readFlow("tokens", "token-page", sb.env).steps;
      const mark = /\/area\/\[masked:[\w-]+\]$/;
      expect(step!.url).toMatch(mark);
      expect(step!.targets?.target?.fingerprint?.url).toMatch(mark);
      expect(await flowsText(client, "tokens", ["browser_navigate", "browser_type"])).not.toContain(token);
      const again = await call(client, "browser_replay", { flow: "token-page", params: { email: "bob@example.com" } });
      expect(again.error, again.text).toBe(false);
      await client.close();

      // A later server gives the token another mark: the page still matches.
      const later = await start("tokens");
      expect((await call(later, "browser_navigate", { url: page })).error).toBe(false);
      const replayed = await call(later, "browser_replay", {
        flow: "token-page",
        params: { email: "carol@example.com" },
      });
      expect(replayed.error, replayed.text).toBe(false);
      expect((await call(later, "browser_snapshot")).text).toMatch(/textbox "Email"[^\n]*: carol@example\.com/);
      await later.close();
    }, 120_000);

    it("saves a vault value in a navigation's address as its mark, and replay stops at that navigation", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("vault-path", sb.env);
      const username = "gracehopper";
      // Its sign-in page is elsewhere; the server hides its values anywhere from its first call on.
      await vaultAdd(
        "vault-path",
        "profile",
        { urls: ["https://profile.example.com/login"], username, password: VAULT_PASSWORD },
        { env: sb.env },
      );
      const client = await start("vault-path");
      const page = `${web.url}/area/${username}`;
      expect((await call(client, "browser_record", { action: "start", name: "vault-page" })).error).toBe(false);
      expect((await call(client, "browser_navigate", { url: page })).error).toBe(false);
      const snap = (await call(client, "browser_snapshot")).text;
      const typed = await call(client, "browser_type", { target: ref(snap, "textbox", "Email"), text: EMAIL });
      expect(typed.error, typed.text).toBe(false);
      expect((await call(client, "browser_record", { action: "stop" })).error).toBe(false);
      const steps = readFlow("vault-path", "vault-page", sb.env).steps;
      // As the browser writes the address, its spaces escaped or not.
      const mark = /\/area\/\[vault:(?: |%20)profile(?: |%20)username\]$/;
      expect(steps.map((s) => s.tool)).toEqual(["browser_navigate", "browser_type"]);
      expect(steps[0]!.args.url).toMatch(mark);
      expect(steps[1]!.url).toMatch(mark);
      expect(await flowsText(client, "vault-path", ["browser_navigate", "browser_type"])).not.toContain(username);

      // The navigation stops: the browser does not open the mark as an address.
      expect((await call(client, "browser_navigate", { url: `${web.url}/login` })).error).toBe(false);
      const stopped = await call(client, "browser_replay", {
        flow: "vault-page",
        params: { email: "bob@example.com" },
      });
      expect(stopped.error).toBe(true);
      expect(stopped.text).toMatch(/Step 1 of 2 \(.*\) failed: the address .* holds a vault value's mark/);
      expect(stopped.text).toContain('"from": 2');
      expect(stopped.text).toMatch(/Page URL: .*\/login$/m);
      // The agent opens the page itself; the next step matches it.
      expect((await call(client, "browser_navigate", { url: page })).error).toBe(false);
      const replayed = await call(client, "browser_replay", {
        flow: "vault-page",
        from: 2,
        params: { email: "carol@example.com" },
      });
      expect(replayed.error, replayed.text).toBe(false);
      expect((await call(client, "browser_snapshot")).text).toMatch(/textbox "Email"[^\n]*: carol@example\.com/);
      await client.close();
    }, 120_000);

    it('with "sharing": "tabs", records only the session that started, and replays in its tabs', async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("team", sb.env);
      writeIdentitySettings("team", { sharing: "tabs", humanize: { level: "light", seed: 7 } }, sb.env);
      const client = await start("team");
      const A = "aaaaaaaa-1111-4111-8111-111111111111";
      const B = "bbbbbbbb-2222-4222-8222-222222222222";
      expect((await call(client, "browser_record", { action: "start", name: "a-only" }, A)).error).toBe(false);
      await call(client, "browser_navigate", { url: `${web.url}/login` }, A);
      await call(client, "browser_navigate", { url: `${web.url}/other` }, B);
      const snapA = (await call(client, "browser_snapshot", {}, A)).text;
      const typed = await call(client, "browser_type", { target: ref(snapA, "textbox", "Email"), text: EMAIL }, A);
      expect(typed.error, typed.text).toBe(false);
      // B is not recording: its own browser_record says so, and its calls stay out of A's flow.
      expect((await call(client, "browser_record", { action: "status" }, B)).text).toMatch(
        /No named flow is being recorded/,
      );
      await call(client, "browser_navigate", { url: `${web.url}/third` }, B);
      const stopped = await call(client, "browser_record", { action: "stop" }, A);
      expect(stopped.error, stopped.text).toBe(false);
      const flow = readFlow("team", "a-only", sb.env);
      expect(flow.steps.map((st) => st.tool)).toEqual(["browser_navigate", "browser_type"]);
      expect(flow.steps[0]!.args).toEqual({ url: `${web.url}/login` });

      // Replayed by A (with human-like input on), in A's tab; B's tab stays where it was.
      const replayed = await call(
        client,
        "browser_replay",
        { flow: "a-only", params: { email: "bob@example.com" } },
        A,
      );
      expect(replayed.error, replayed.text).toBe(false);
      expect((await call(client, "browser_snapshot", {}, B)).text).toContain(`${web.url}/third`);
      const after = (await call(client, "browser_snapshot", {}, A)).text;
      expect(after).toContain(`${web.url}/login`);
      expect(after).toMatch(/textbox "Email"[^\n]*: bob@example\.com/);
      await client.close();
    }, 120_000);
  },
);
