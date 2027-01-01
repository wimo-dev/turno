import { readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type Browser, chromium } from "patchright-core";
import type { SecretStore } from "turno-core/secrets";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { flowPath, readFlow } from "../src/flows.js";
import { addIdentity } from "../src/identities.js";
import { Redactor } from "../src/redact.js";
import { chromeEnv } from "../src/settings.js";
import { SENSITIVE_MARK } from "../src/sensitive.js";
import { TeachSession } from "../src/teach.js";
import { vaultAdd, vaultRemove } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { memorySecretStore } from "./helpers/memory-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * Teach mode against a real Google Chrome (headless): the person's input, made with the
 * protocol's trusted input as a person's would be, is saved as a flow that the server in dist/
 * (built by the global setup) replays, and a password typed by the person never reaches the flow.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const PASSWORD = 'Te4ch pass&<"word">';

const PAGE = `<!doctype html><title>Order</title>
<form id="order" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'Ordered ' + this.who.value + (this.gift.checked ? ' as a gift' : '');">
  <label>Name <input name="who"></label>
  <label>Password <input name="pw" type="password"></label>
  <label><input name="gift" type="checkbox"> Gift wrap</label>
  <button>Order</button>
</form>
<p id="out" role="status"></p>`;

const CARD = "4242424242424242";
const TOKEN = "Tok-3n-value";
const NOTE = "Secret n0te";
const TFA = "778899";
const PINK = "Pink-v4lue";

/** Fields named like secrets, in a text area and an editable element too, and a page that shows one again. */
const SECRETS = `<!doctype html><title>Pay</title>
<form id="pay">
  <label>Notes <textarea name="api_token"></textarea></label>
  <div contenteditable="true" id="secretNote" role="textbox" aria-label="Note"></div>
  <label>Second step <input name="tfa"></label>
  <label>Color <input name="hotPink"></label>
  <label>Card <input name="cardnumber"></label>
  <button type="button" id="confirm" onclick="this.textContent = 'Pay with ' + this.form.cardnumber.value">Pay</button>
</form>`;

/**
 * A sign-in page with a hidden user name field first, then two named like one: the first in an
 * open shadow root, where browser_login's locators find it too.
 */
const SIGN_IN = `<!doctype html><title>Sign in</title>
<script>customElements.define("user-box", class extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<label>User <input name="user"></label>'; }
});</script>
<form id="login" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'Signed in';">
  <input name="email" style="display:none">
  <user-box></user-box>
  <label>Hint <input name="login_hint"></label>
  <label>Password <input name="pw" type="password"></label>
  <button>Sign in</button>
</form>
<p id="out" role="status"></p>`;

describe.skipIf(reason)(`teach mode with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  let sb: Sandbox;
  let browser: Browser;
  let server: Server;
  let url = "";
  beforeAll(async () => {
    sb = sandbox();
    addIdentity("teach", sb.env);
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(req.url === "/secrets" ? SECRETS : req.url === "/login" ? SIGN_IN : PAGE);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/order`;
    browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(sb.env) });
  });
  afterAll(async () => {
    await browser?.close();
    await new Promise((r) => server?.close(r));
    if (sb) {
      await stopSandboxProcesses(sb.home);
      sb.cleanup();
    }
  });

  /**
   * A teach session on a fresh context, with the person's steps done by `act`. `reports` holds
   * what crossed the binding from the page, as it came.
   */
  async function teach(
    name: string,
    act: (page: import("patchright-core").Page) => Promise<void>,
    start = url,
    store?: SecretStore,
  ) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const session = new TeachSession(context, { id: "teach", env: sb.env }, new Redactor(), name, () => {}, store);
    const reports: string[] = [];
    const inner = session as unknown as { report(p: unknown, r: unknown): void };
    const report = inner.report.bind(session);
    inner.report = (p, r) => {
      reports.push(JSON.stringify(r));
      report(p, r);
    };
    await session.start(start, page);
    await act(page);
    // The last report crosses the protocol after the input: wait for it.
    await expect.poll(() => session.count, { timeout: 5_000 }).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 300));
    await session.stop();
    const views = JSON.stringify(session.views());
    const saved = session.save([]);
    await context.close();
    return { ...saved, views, reports };
  }

  it("saves the person's three steps as a flow that browser_replay runs again", async () => {
    const { flow } = await teach("order", async (page) => {
      await page.getByLabel("Name").click();
      await page.keyboard.type("Ada");
      await page.getByLabel("Gift wrap").click();
      await page.getByRole("button", { name: "Order" }).click();
      await expect.poll(() => page.textContent("#out")).toBe("Ordered Ada as a gift");
    });
    expect(flow.steps.map((s) => s.tool)).toEqual([
      "browser_navigate",
      "browser_type",
      "browser_click",
      "browser_click",
    ]);
    const typed = flow.params.find((p) => !p.sensitive);
    expect(typed).toMatchObject({ default: "Ada" });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--identity", "teach", "--headless"],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "teach-replay", version: "0.0.0" });
    await client.connect(transport);
    try {
      const text = async (name: string, args: Record<string, unknown>) =>
        ((await client.callTool({ name, arguments: args })) as { content: { text?: string }[] }).content
          .map((c) => c.text ?? "")
          .join("\n");
      const replayed = await text("browser_replay", { flow: "order", params: { [typed!.name]: "Grace" } });
      expect(replayed).not.toMatch(/failed/i);
      expect(await text("browser_snapshot", {})).toContain("Ordered Grace as a gift");
    } finally {
      await transport.close();
    }
  }, 120_000);

  it("saves a random token in a page's address as a mark, and a fresh server's replay still matches the page", async () => {
    const token = "Zt4kQ9wLr2Xm8Vb3Nc7Jd5Hs";
    const page = url.replace(/\/order$/, `/area/${token}`);
    const { flow, file } = await teach(
      "token-page",
      async (p) => {
        await p.getByLabel("Name").click();
        await p.keyboard.type("Ada");
        await p.getByLabel("Gift wrap").click();
        await p.getByRole("button", { name: "Order" }).click();
        await expect.poll(() => p.textContent("#out")).toBe("Ordered Ada as a gift");
      },
      page,
    );
    const mark = /\/area\/\[masked:[\w-]+\]$/;
    expect(flow.steps[0]).toMatchObject({ tool: "browser_navigate" });
    expect(flow.steps[0]!.args.url).toMatch(mark);
    for (const step of flow.steps.slice(1)) {
      expect(step.url).toMatch(mark);
      for (const target of Object.values(step.targets ?? {}))
        expect(target.fingerprint?.url ?? "").not.toContain(token);
    }
    expect(readFileSync(file, "utf8")).not.toContain(token);
    const typed = flow.params.find((p) => !p.sensitive);

    // A fresh server never gave the mark: the navigation stops with an error, and the agent opens
    // the page itself and replays the person's steps from the next one.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--identity", "teach", "--headless"],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "teach-replay", version: "0.0.0" });
    await client.connect(transport);
    try {
      const text = async (name: string, args: Record<string, unknown>) =>
        ((await client.callTool({ name, arguments: args })) as { content: { text?: string }[] }).content
          .map((c) => c.text ?? "")
          .join("\n");
      const stopped = await text("browser_replay", { flow: "token-page", params: { [typed!.name]: "Grace" } });
      expect(stopped).toMatch(
        /Step 1 of \d+ \(.*\) failed: \[masked:[\w-]+\] in .* is not a value this browser masked/,
      );
      expect(stopped).toContain('"from": 2');
      await text("browser_navigate", { url: page });
      const replayed = await text("browser_replay", {
        flow: "token-page",
        from: 2,
        params: { [typed!.name]: "Grace" },
      });
      expect(replayed).not.toMatch(/failed/i);
      expect(await text("browser_snapshot", {})).toContain("Ordered Grace as a gift");
    } finally {
      await transport.close();
    }
  }, 120_000);

  it("saves a vault value in the start address as its mark, and replay stops at that navigation instead of opening the mark", async () => {
    // A store the replaying server reads too: it hides the vault's values from its first call on.
    // Its sign-in page is elsewhere, so no step here signs in to it; its values are hidden anywhere.
    fakeSecretStore(sb);
    const username = "gracehopper";
    const site = { urls: ["https://profile.example.com/login"], username, password: "Pr0file pass-word" };
    await vaultAdd("teach", "profile", site, { env: sb.env });
    onTestFinished(() => vaultRemove("teach", "profile", { env: sb.env }).then(() => {}));
    const page = url.replace(/\/order$/, `/area/${username}`);
    const { flow, file } = await teach(
      "vault-page",
      async (p) => {
        await p.getByLabel("Name").click();
        await p.keyboard.type("Ada");
        await p.getByLabel("Gift wrap").click();
        await p.getByRole("button", { name: "Order" }).click();
        await expect.poll(() => p.textContent("#out")).toBe("Ordered Ada as a gift");
      },
      page,
    );
    const mark = /\/area\/\[vault: profile username\]$/;
    expect(flow.steps[0]).toMatchObject({ tool: "browser_navigate" });
    expect(flow.steps[0]!.args.url).toMatch(mark);
    for (const step of flow.steps.slice(1)) expect(step.url).toMatch(mark);
    expect(readFileSync(file, "utf8")).not.toContain(username);
    const typed = flow.params.find((p) => !p.sensitive);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--identity", "teach", "--headless"],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "teach-replay", version: "0.0.0" });
    await client.connect(transport);
    try {
      const text = async (name: string, args: Record<string, unknown>) =>
        ((await client.callTool({ name, arguments: args })) as { content: { text?: string }[] }).content
          .map((c) => c.text ?? "")
          .join("\n");
      // The navigation stops: the browser does not open the mark as an address.
      const stopped = await text("browser_replay", { flow: "vault-page", params: { [typed!.name]: "Grace" } });
      expect(stopped).toMatch(/Step 1 of \d+ \(.*\) failed: the address .* holds a vault value's mark/);
      expect(stopped).toContain('"from": 2');
      expect(stopped).not.toMatch(/Page URL: .*vault/);
      // The agent opens the page itself; the rest of the steps match it.
      await text("browser_navigate", { url: page });
      const replayed = await text("browser_replay", {
        flow: "vault-page",
        from: 2,
        params: { [typed!.name]: "Grace" },
      });
      expect(replayed).not.toMatch(/failed/i);
      expect(await text("browser_snapshot", {})).toContain("Ordered Grace as a gift");
    } finally {
      await transport.close();
    }
  }, 120_000);

  it("keeps the start address without its query and fragment", async () => {
    const { flow, file } = await teach(
      "magic-link",
      async (page) => {
        await page.getByLabel("Gift wrap").click();
      },
      `${url}?code=Sso-c0de#token=Fr4g`,
    );
    expect(flow.steps[0]).toMatchObject({ tool: "browser_navigate", args: { url } });
    expect(readFileSync(file, "utf8")).not.toMatch(/Sso-c0de|Fr4g/);
  }, 60_000);

  async function shownField(name: string, act: Parameters<typeof teach>[1]) {
    const { flow, file, reports, views } = await teach(name, async (page) => {
      await page.getByLabel("Password").evaluate((el) => el.setAttribute("name", "entry"));
      await act(page);
      await page.keyboard.press("Tab");
    });
    expect(flow.params).toHaveLength(1);
    expect("default" in flow.params[0]!).toBe(false);
    expect(flow.params[0]!.sensitive).toBe(true);
    expect([...reports, views, readFileSync(file, "utf8")].some((text) => text.includes("apricot"))).toBe(false);
  }

  it("keeps no default for a password field shown as plain text", async () => {
    await shownField("shown", async (page) => {
      const field = page.getByLabel("Password");
      await field.evaluate((el) => el.setAttribute("type", "text"));
      await field.fill("apricot");
    });
  }, 60_000);

  it("keeps no default when typing spans a password toggle", async () => {
    await shownField("continued", async (page) => {
      const field = page.getByLabel("Password");
      await field.focus();
      await page.keyboard.type("apr");
      await field.evaluate((el) => el.setAttribute("type", "text"));
      await page.keyboard.type("icot");
    });
  }, 60_000);

  it("keeps no default when the page hides the password again", async () => {
    await shownField("hidden", async (page) => {
      const field = page.getByLabel("Password");
      await field.evaluate((el) => el.setAttribute("type", "text"));
      await field.fill("apricot");
      await field.evaluate((el) => el.setAttribute("type", "password"));
    });
  }, 60_000);

  it("keeps no default when a mouse press reveals the password", async () => {
    await shownField("pressed", async (page) => {
      const field = page.getByLabel("Password");
      await field.evaluate((el) => {
        const eye = document.createElement("button");
        eye.textContent = "Show password";
        eye.onmousedown = () => {
          el.setAttribute("type", "text");
          eye.focus();
        };
        document.body.append(eye);
      });
      await field.fill("apricot");
      await page.getByText("Show password").click();
      expect(await field.getAttribute("type")).toBe("text");
    });
  }, 60_000);

  it("keeps no default for a password shown inside an open shadow root", async () => {
    await shownField("component", async (page) => {
      await page.evaluate(() => {
        const root = document.body.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
        const field = document.createElement("input");
        field.type = "password";
        const eye = document.createElement("button");
        eye.textContent = "Reveal";
        eye.onclick = () => {
          field.type = "text";
        };
        root.append(field, eye);
      });
      await page.getByText("Reveal").click();
      await page.locator("div input[type=text]").fill("apricot");
    });
  }, 60_000);

  it("keeps no default for a text input replacing a password under the same parent", async () => {
    await shownField("replaced", async (page) => {
      const field = page.getByLabel("Password");
      await field.evaluate((el) => {
        const parent = el.parentElement!;
        el.remove();
        parent.append(document.createElement("input"));
      });
      await field.fill("apricot");
    });
  }, 60_000);

  it("never writes a password the person typed: not in the flow, not in what the panel shows", async () => {
    const { file, views } = await teach("sign-in", async (page) => {
      await page.getByLabel("Name").click();
      await page.keyboard.type("ada");
      await page.getByLabel("Password").click();
      await page.keyboard.type(PASSWORD);
      await page.keyboard.press("Enter");
      await expect.poll(() => page.textContent("#out")).toBe("Ordered ada");
    });
    expect(file).toBe(flowPath("teach", "sign-in", sb.env));
    const written = readFileSync(file, "utf8");
    // Counted, never shown.
    expect(
      [written, views].filter((t) => t.includes(PASSWORD) || t.includes(encodeURIComponent(PASSWORD))),
    ).toHaveLength(0);
    const flow = readFlow("teach", "sign-in", sb.env);
    const secret = flow.params.filter((p) => p.sensitive);
    expect(secret).toHaveLength(1);
    expect(secret[0]).not.toHaveProperty("default");
    expect(flow.steps.map((s) => s.tool)).toEqual([
      "browser_navigate",
      "browser_type",
      "browser_type",
      "browser_press_key",
    ]);
  }, 60_000);
  it("keeps in the page what is typed into a field named like a secret, and what the page shows of it again", async () => {
    const { flow, file, reports } = await teach(
      "secrets",
      async (page) => {
        await page.getByLabel("Notes").click();
        await page.keyboard.type(TOKEN);
        // Enter in a text area is a new line of the typing, not a key step.
        await page.keyboard.press("Enter");
        await page.keyboard.type("more");
        await page.locator("#secretNote").click();
        await page.keyboard.type(NOTE);
        await page.getByLabel("Second step").click();
        await page.keyboard.type(TFA);
        await page.getByLabel("Color").click();
        await page.keyboard.type(PINK);
        await page.getByLabel("Card").click();
        await page.keyboard.type(CARD);
        await page.locator("#confirm").click();
        await expect.poll(() => page.textContent("#confirm")).toBe(`Pay with ${CARD}`);
        // The page shows it again: the click on it after that is reported without it.
        await page.locator("#confirm").click();
      },
      `${url.replace("/order", "/secrets")}`,
    );
    const values = [TOKEN, NOTE, TFA, PINK, CARD];
    // Every string of each report, keys included; its numbers are metadata (`at`, an epoch-ms time
    // that can hold TFA's digits, and `chars`), never what was typed.
    const strings = (r: string) => JSON.stringify(JSON.parse(r), (_k, v) => (typeof v === "number" ? undefined : v));
    expect(reports.filter((r) => values.some((v) => strings(r).includes(v)))).toEqual([]);
    // The report CI flagged: its time held TFA's digits. A typed value is still caught.
    const timed = JSON.stringify({ kind: "click", url, at: 1797477889934 });
    expect([timed.includes(TFA), strings(timed).includes(TFA)]).toEqual([true, false]);
    expect(strings(JSON.stringify({ kind: "type", value: TFA, at: 1 }))).toContain(TFA);
    expect(flow.steps.map((s) => s.tool)).toEqual([
      "browser_navigate",
      "browser_type",
      "browser_type",
      "browser_type",
      "browser_type",
      "browser_type",
      "browser_click",
      "browser_click",
    ]);
    expect(flow.params.every((p) => p.sensitive && p.default === undefined)).toBe(true);
    const shown = flow.steps[7]!.targets!.target!;
    expect(shown.description).toBe(`Pay with ${SENSITIVE_MARK}`);
    expect(readFileSync(file, "utf8")).not.toMatch(new RegExp(values.join("|")));
  }, 60_000);

  it("folds into browser_login only the visible user name field it fills, in a shadow root too", async () => {
    const store = memorySecretStore();
    const signIn = url.replace("/order", "/login");
    await vaultAdd("teach", "local", { urls: [signIn], username: "ada", password: PASSWORD }, { env: sb.env, store });
    const { flow } = await teach(
      "fold",
      async (page) => {
        await page.getByLabel("User").click();
        await page.keyboard.type("ada");
        await page.getByLabel("Hint").click();
        await page.keyboard.type("work");
        await page.getByLabel("Password").click();
        // A value that is also the field's type: what the page reports of the field is unchanged.
        await page.keyboard.type("password");
        await page.keyboard.press("Enter");
        await expect.poll(() => page.textContent("#out")).toBe("Signed in");
      },
      signIn,
      store,
    );
    expect(flow.steps.map((s) => `${s.tool}${s.signInSubmit ? " (submit)" : ""}`)).toEqual([
      "browser_navigate",
      "browser_type",
      "browser_login",
      "browser_press_key (submit)",
    ]);
    expect(flow.params.map((p) => p.default)).toEqual(["work"]);
  }, 60_000);
});
