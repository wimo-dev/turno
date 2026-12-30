import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { requireSecretStore } from "turno-core/secrets";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions as BrowserApi } from "../../src/api.js";
import type { VaultInput } from "../../src/cli/context.js";
import * as flowCmd from "../../src/cli/flows.js";
import { junitFlowReport, summarizeFlowReport } from "../../src/flow-report.js";
import { identityDir, identityStateDir } from "../../src/ids.js";
import { readCredential, vaultAdd, vaultSite, vaultTransferIn, vaultTransferOut } from "../../src/vault.js";
import { type Sandbox, expectMode, sandbox } from "../helpers/sandbox.js";
import { parseTotpSecret, totp } from "../../src/totp.js";
import { flowSecretEnv } from "../helpers/flow-secret-store.js";
import { cli, ctx, fakeIo, real } from "./helpers.js";
import { fakeProgram, slashes } from "../helpers/programs.js";

/**
 * `record|flows|replay|traces`. The real turno-browser from the workspace runs
 * against the sandbox HOME for identity.json and flow files; replay and the trace viewer come
 * from a fake, so no browser starts.
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

type IoOf = Parameters<typeof flowCmd.replay>[2];
const replay = (m: BrowserApi, args: string[], io: IoOf, input?: VaultInput) =>
  flowCmd.replay(ctx(m, input ? { input } : {}), args, io);
const traces = (m: BrowserApi, args: string[], io: IoOf) => flowCmd.traces(ctx(m), args, io);
const run = (p: Promise<number>) => p.then(String, (e: Error) => e.message);
const settingsFile = (id: string) => join(sb.home, ".local", "share", "turno", "browser", "identities", `${id}.json`);
const flowsFolder = (id: string) => join(sb.home, ".local", "share", "turno", "browser", "flows", id);

async function browser(args: string[]) {
  const io = fakeIo(sb.env);
  const code = await run(cli(await real()).command.run(args, io));
  return { code, out: io.lines.join("\n"), err: io.errors.join("\n") };
}

const FLOW = {
  version: 1,
  name: "sign-in",
  description: "Sign in to the example site",
  identity: "work",
  created: "2026-11-18T10:00:00.000Z",
  updated: "2026-11-18T10:00:00.000Z",
  params: [
    { name: "email", sensitive: false, default: "alice@example.com" },
    { name: "password", sensitive: true },
  ],
  steps: [
    { tool: "browser_navigate", args: { url: "https://example.com/login" } },
    {
      tool: "browser_type",
      args: { text: { $param: "email" } },
      targets: { target: { description: "Email", locators: [{ kind: "css", selector: "css=#email" }] } },
    },
    {
      tool: "browser_type",
      args: { text: { $param: "password" } },
      targets: { target: { description: "Password", locators: [{ kind: "css", selector: "css=#pw" }] } },
    },
    { tool: "browser_login", args: { site: "mail" } },
  ],
};

function saveFlow(id: string, flow: Record<string, unknown> = FLOW): void {
  mkdirSync(flowsFolder(id), { recursive: true });
  writeFileSync(join(flowsFolder(id), `${flow.name}.json`), JSON.stringify(flow));
}

describe("turno-browser record and set --record-*", () => {
  it("shows what an identity records, turns parts on, refuses bad combinations, and turns it all off", async () => {
    expect((await browser(["add", "work"])).code).toBe("0");
    const none = await browser(["record", "work"]);
    expect(none.out).toMatch(/records\s+nothing \(the agent can still record a flow with browser_record\)/);
    expect(slashes(none.out)).toMatch(/flows\s+~\/\.local\/share\/turno\/browser\/flows\/work/);

    const on = await browser(["record", "work", "--flows", "--traces", "--max-size", "50MB"]);
    expect(on.code).toBe("0");
    expect(on.out).toMatch(/records\s+flows, traces \(up to 50MB\)/);
    expect(JSON.parse(readFileSync(settingsFile("work"), "utf8"))).toMatchObject({
      version: 7,
      record: { flows: true, traces: true, maxSize: "50MB" },
    });

    const json = await browser(["record", "work", "--json"]);
    expect(JSON.parse(json.out)).toMatchObject({ id: "browser:work", dryRun: false, record: { flows: true } });
    expect((await browser(["record", "work", "--max-size", "1MB"])).code).toMatch(
      /--max-size must be a size from "10MB"/,
    );
    expect((await browser(["record", "work", "--off", "--flows"])).code).toMatch(/--off does not go with/);
    expect((await browser(["record", "work", "--off", "--dry-run"])).out).toMatch(
      /\(dry run\) would set record of "work" to null/,
    );
    expect(JSON.parse(readFileSync(settingsFile("work"), "utf8")).record).toBeDefined();
    expect((await browser(["record", "work", "--off"])).code).toBe("0");
    expect(JSON.parse(readFileSync(settingsFile("work"), "utf8")).record).toBeUndefined();
  });

  it("set takes --record-* like the other identity.json groups", async () => {
    await browser(["add", "work"]);
    const set = await browser(["set", "work", "--record-screenshots", "true", "--record-max-size", "20MB"]);
    expect(set.code).toBe("0");
    expect(set.out).toMatch(/recording\s+screenshots \(up to 20MB\)/);
    expect((await browser(["set", "work", "--record-traces", "maybe"])).code).toMatch(
      /--record-traces must be true or false/,
    );
    expect((await browser(["set", "work", "--record-max-size", "20TB"])).code).toMatch(
      /--record-max-size must be a size/,
    );
    expect((await browser(["set", "work", "--no-record", "--record-flows", "true"])).code).toMatch(
      /--no-record does not go with the other --record flags/,
    );
    expect((await browser(["set", "work", "--no-record"])).code).toBe("0");
    expect(JSON.parse(readFileSync(settingsFile("work"), "utf8")).record).toBeUndefined();
  });
});

describe("turno-browser flows", () => {
  it.skipIf(process.platform === "win32")(
    "exports a vault login as a runtime reference and marks unsupported steps",
    async () => {
      Object.assign(sb.env, flowSecretEnv(sb));
      expect((await browser(["add", "work"])).code).toBe("0");
      const username = "export-fixture-account";
      const password = "export-fixture-password";
      await vaultAdd("work", "mail", { urls: ["https://example.com/login"], username, password }, { env: sb.env });
      const seed = "JBSWY3DPEHPK3PXP";
      const code = totp(parseTotpSecret(seed), Date.now() + 30_000);
      await vaultAdd(
        "work",
        "codes",
        { urls: ["https://example.com"], username, password, totp: seed },
        { env: sb.env },
      );
      const token = "0179a0233df8a6c68541d09e781520fa";
      const halves = [password.slice(0, 11), password.slice(11)];
      const thirds = [password.slice(0, 7), password.slice(7, 14), password.slice(14)];
      const short = ["le", "5f", "2s"];
      const supplied = ["stored-first", "stored-second"];
      sb.env.TURNO_BROWSER_FLOW_PARAMS = JSON.stringify({ password: "keychain:export-reference" });
      await requireSecretStore(sb.env).set("export-reference", supplied.join(""));
      await vaultAdd(
        "work",
        "short",
        {
          urls: ["https://example.com"],
          username,
          password: short.join(""),
        },
        { env: sb.env },
      );
      saveFlow("work", {
        ...FLOW,
        steps: [
          FLOW.steps[0],
          { tool: "browser_login", args: { site: "mail" } },
          { tool: "browser_evaluate", args: { function: password } },
          { tool: "browser_wait_for", args: { text: username } },
          { tool: "browser_wait_for", args: { text: seed } },
          { tool: "browser_wait_for", args: { text: code } },
          { tool: "browser_navigate", args: { url: `https://example.com/reset/${token}` } },
          { tool: "browser_navigate", args: { url: "https://example.com/next?view=private#section" } },
          ...[...halves, ...thirds, ...short].map((text) => ({ tool: "browser_wait_for", args: { text } })),
          { tool: "browser_navigate", args: { url: `https://example.com/${halves[0]}` } },
          { tool: "browser_wait_for", args: { text: halves[1] } },
          ...supplied.map((text) => ({ tool: "browser_wait_for", args: { text } })),
        ],
      });
      const file = join(sb.home, "sign-in.spec.ts");
      const exportArgs = ["flows", "work", "sign-in", "--playwright", file];
      expect((await browser(exportArgs)).code).toContain("TURNO_BROWSER_FLOW_EXPORT=on");
      expect(existsSync(file)).toBe(false);
      const enabled = [...exportArgs, "--flow-export", "on"];
      expect((await browser([...enabled, "--dry-run"])).code).toBe("0");
      expect(existsSync(file)).toBe(false);
      expect((await browser(enabled)).code).toBe("0");
      const source = readFileSync(file, "utf8");
      expect(source).toContain('await import("turno-browser/flow-test")');
      expect(source).toContain('flowVaultLogin(page, "work", "mail"');
      expect(source).toContain("TODO Step 3 (browser_evaluate)");
      for (const step of [4, 5, 6]) expect(source).toContain(`TODO Step ${step} (browser_wait_for)`);
      expect(source).toContain("TODO Step 7 (browser_navigate)");
      expect(source).toContain('await page.goto("https://example.com/next");');
      for (let i = 9; i <= 20; i++) expect(source).toContain(`TODO Step ${i} (`);
      expect([...halves, ...thirds, ...short, ...supplied].some((part) => source.includes(JSON.stringify(part)))).toBe(
        false,
      );
      expect(source.includes(`https://example.com/${halves[0]}`)).toBe(false);
      expect([username, password, seed, code, token, "view=private", "#section"].some((v) => source.includes(v))).toBe(
        false,
      );
      const fields = (await browser(["flows", "--json=fields"])).out;
      for (const field of ["file", "todos", "dryRun"]) expect(fields).toContain(field);
      expect((await browser(enabled)).code).toContain("already exists");
      expect(readFileSync(file, "utf8")).toBe(source);
    },
  );

  it("escapes XML metacharacters and replaces invalid XML characters", () => {
    const name = 'A & B < "C"';
    const message = "Missing <target> & 'text'\u0000";
    const source = junitFlowReport(summarizeFlowReport("browser:work", [{ name, ok: false, time: 1.25, message }]));
    expect(XMLValidator.validate(source)).toBe(true);
    const parsed = new XMLParser({ ignoreAttributes: false, parseAttributeValue: true }).parse(source);
    expect(parsed.testsuites.testsuite.testcase).toMatchObject({
      "@_name": name,
      "@_time": 1.25,
      failure: { "@_message": message.replace("\u0000", "\ufffd"), "#text": message.replace("\u0000", "\ufffd") },
    });
  });

  it("emits CI reports without replay text and leaves the listing alone", async () => {
    const base = await real();
    base.addIdentity("work", sb.env);
    for (const name of ["alpha", "beta", "auto-saved"]) saveFlow("work", { ...FLOW, name });
    const calls: string[] = [];
    const fixtureValue = "ci-fixture-value";
    const command = cli({
      ...base,
      async replayFlow(_id, name) {
        calls.push(name);
        return { ok: name === "alpha", text: `### Error\nStep 2 of 3 (browser_wait_for) failed: ${fixtureValue}` };
      },
    }).command;
    sb.env.TURNO_BROWSER_FLOW_REPORT = "on";
    async function flows(...args: string[]) {
      const io = fakeIo(sb.env);
      const code = await run(command.run(["flows", "work", ...args], io));
      const output = io.lines.join("\n");
      expect(output.includes(fixtureValue) || io.errors.join("\n").includes(fixtureValue)).toBe(false);
      return { code, output };
    }
    expect((await flows()).code).toBe("0");
    expect(calls).toEqual([]);
    for (const flags of [
      ["--playwright", join(sb.home, "flow.spec.ts")],
      ["--flow-export", "on"],
    ]) {
      expect((await flows("alpha", "--report", "json", ...flags)).code).toContain("--report goes one at a time");
    }
    expect(calls).toEqual([]);
    const json = await flows("--report");
    expect(json.code).toBe("1");
    expect(JSON.parse(json.output)).toMatchObject({
      tests: 2,
      failures: 1,
      flows: [
        { name: "alpha", ok: true, time: expect.any(Number) },
        { name: "beta", ok: false, time: expect.any(Number), message: "Step 2 of 3 failed." },
      ],
    });
    const junit = await flows("alpha", "beta", "--report", "junit");
    expect(junit.code).toBe("1");
    expect(XMLValidator.validate(junit.output)).toBe(true);
    const parsed = new XMLParser({ ignoreAttributes: false, parseAttributeValue: true }).parse(junit.output);
    expect(parsed.testsuites).toMatchObject({
      "@_tests": 2,
      "@_failures": 1,
      "@_errors": 0,
      "@_time": expect.any(Number),
      testsuite: {
        "@_name": "browser:work",
        "@_tests": 2,
        "@_failures": 1,
        "@_skipped": 0,
        testcase: [
          { "@_name": "alpha", "@_classname": "browser:work", "@_time": expect.any(Number) },
          {
            "@_name": "beta",
            "@_classname": "browser:work",
            "@_time": expect.any(Number),
            failure: { "@_message": "Step 2 of 3 failed.", "@_type": "FlowFailure", "#text": "Step 2 of 3 failed." },
          },
        ],
      },
    });
    expect(parsed.testsuites.testsuite.testcase[0].failure).toBeUndefined();
    expect(calls).toEqual(["alpha", "beta", "alpha", "beta"]);
  });

  it("lists, shows and removes saved flows", async () => {
    await browser(["add", "work"]);
    expect((await browser(["flows", "work"])).out).toMatch(/No saved flows for "work"/);
    saveFlow("work");
    const list = await browser(["flows", "work"]);
    expect(list.out).toMatch(/sign-in\s+4\s+email, password\*/);
    expect(list.out).toMatch(/\* sensitive: no value is saved/);
    const json = JSON.parse((await browser(["flows", "work", "--json"])).out);
    expect(json).toMatchObject([
      {
        name: "sign-in",
        steps: 4,
        auto: false,
        file: join("~", ".local", "share", "turno", "browser", "flows", "work", "sign-in.json"),
      },
    ]);
    const show = await browser(["flows", "work", "sign-in"]);
    expect(show.out).toMatch(/1\. browser_navigate https:\/\/example\.com\/login/);
    expect(show.out).toMatch(/2\. browser_type Email with \{email\}/);
    expect(show.out).toMatch(/4\. browser_login site "mail"/);
    expect(show.out).toMatch(/password\s+sensitive: give it at replay \(keychain:<item>\)/);
    expect((await browser(["flows", "work", "nope"])).code).toMatch(/has no flow "nope" \(saved: sign-in\)/);
    expect((await browser(["flows", "work", "sign-in", "--remove", "--dry-run"])).out).toMatch(
      /\(dry run\) would delete/,
    );
    expect(existsSync(join(flowsFolder("work"), "sign-in.json"))).toBe(true);
    expect((await browser(["flows", "work", "sign-in", "--remove"])).code).toBe("0");
    expect(existsSync(join(flowsFolder("work"), "sign-in.json"))).toBe(false);
    const key = { tool: "browser_press_key", args: { key: { $param: "key" } } };
    saveFlow("work", { ...FLOW, name: "code", params: [{ name: "key", sensitive: true }], steps: [key] });
    expect((await browser(["flows", "work", "code"])).out).toMatch(/1\. browser_press_key \{key\}/);
  });

  it("runs changed flows after a flow edit or an identity settings edit", async () => {
    const { suite, calls } = await suiteFixture();
    expect(await suite()).toEqual({ code: "unknown option --identity", report: undefined });
    expect(calls).toEqual([]);
    expect(existsSync(join(identityStateDir("work", sb.env), "flow-runs"))).toBe(false);
    expect(await suite(["--only-changed"])).toMatchObject({ code: "0", report: { passed: 2, skipped: 0 } });
    expect(calls.splice(0)).toEqual(["alpha", "beta"]);
    expect(await suite(["--only-changed"])).toMatchObject({ code: "0", report: { passed: 0, skipped: 2 } });
    expect(calls).toEqual([]);

    saveFlow("work", { ...FLOW, name: "alpha", description: "Changed", updated: FLOW.updated });
    expect(await suite(["--only-changed"])).toMatchObject({ code: "0", report: { passed: 1, skipped: 1 } });
    expect(calls.splice(0)).toEqual(["alpha"]);

    writeFileSync(settingsFile("work"), JSON.stringify({ locale: "en-US" }));
    expect(await suite([], { TURNO_BROWSER_ONLY_CHANGED: "on" })).toMatchObject({
      code: "0",
      report: { passed: 2, skipped: 0 },
    });
    expect(calls).toEqual(["alpha", "beta"]);
  });

  it("retries failed flows once, reports flaky runs and keeps failures separate", async () => {
    const outcomes = [true, false, false, false, true, false, true];
    const { suite, calls } = await suiteFixture(() => outcomes.shift() ?? false);
    expect(await suite(["alpha", "--detect-flaky"])).toMatchObject({ code: "0", report: { passed: 1 } });
    expect(calls.splice(0)).toEqual(["alpha"]);
    expect(await suite(["beta", "--detect-flaky", "--allow-flaky"])).toMatchObject({
      code: "1",
      report: { failed: 1, flaky: 0, flows: [{ name: "beta", status: "failed", attempts: 2 }] },
    });
    expect(calls.splice(0)).toEqual(["beta", "beta"]);
    expect(existsSync(join(identityStateDir("work", sb.env), "flow-runs"))).toBe(false);
    expect(await suite(["alpha", "--only-changed"], { TURNO_BROWSER_DETECT_FLAKY: "on" })).toMatchObject({
      code: "1",
      report: { failed: 0, flaky: 1, flows: [{ name: "alpha", status: "flaky", attempts: 2 }] },
    });
    expect(calls.splice(0)).toEqual(["alpha", "alpha"]);
    expect(await suite(["alpha", "--only-changed", "--allow-flaky"])).toMatchObject({
      code: "0",
      report: { flows: [{ name: "alpha", status: "skipped", previous: "flaky", attempts: 0 }] },
    });
    expect(calls).toEqual([]);
    expect(await suite(["alpha", "--detect-flaky"], { TURNO_BROWSER_ALLOW_FLAKY: "on" })).toMatchObject({
      code: "0",
      report: { failed: 0, flaky: 1, flows: [{ name: "alpha", status: "flaky", attempts: 2 }] },
    });
    expect(calls).toEqual(["alpha", "alpha"]);
  });

  it("keeps flows for an identity named run", async () => {
    await browser(["add", "run"]);
    saveFlow("run");
    expect((await browser(["flows", "run", "sign-in"])).out).toContain("browser_login");
  });

  it("keeps an edited flow eligible when its input changed during replay", async () => {
    let edit = true;
    const { suite, calls } = await suiteFixture(() => {
      if (edit) saveFlow("work", { ...FLOW, name: "alpha", description: "Edited during replay" });
      return true;
    });
    expect(await suite(["alpha", "--only-changed", "--detect-flaky"])).toMatchObject({
      code: "1",
      report: { passed: 0, changed: 1, flows: [{ name: "alpha", status: "changed", attempts: 1, recorded: false }] },
    });
    edit = false;
    expect(await suite(["alpha", "--only-changed"])).toMatchObject({ code: "0", report: { passed: 1 } });
    expect(calls).toEqual(["alpha", "alpha"]);
  });

  it.skipIf(process.platform === "win32")(
    "runs again when referenced vault metadata or a nested flow changes",
    async () => {
      const env = suiteSecretEnv();
      const { suite, calls } = await suiteFixture();
      const login = (url: string) =>
        vaultAdd("work", "mail", { urls: [url], username: "fixture", password: "suite-fixture-value" }, { env });
      await login("https://example.test/login");
      saveFlow("work", { ...FLOW, name: "parent", steps: [{ tool: "browser_replay", args: { flow: "alpha" } }] });
      const args = ["parent", "--only-changed"];
      expect(await suite(args, env)).toMatchObject({ code: "0", report: { passed: 1 } });
      expect(await suite(args, env)).toMatchObject({ code: "0", report: { skipped: 1 } });
      await login("https://other.test/login");
      expect(await suite(args, env)).toMatchObject({ code: "0", report: { passed: 1 } });
      saveFlow("work", { ...FLOW, name: "alpha", description: "Nested edit" });
      expect(await suite(args, env)).toMatchObject({ code: "0", report: { passed: 1 } });
      expect(calls).toEqual(["parent", "parent", "parent"]);
      const record = readFileSync(join(identityStateDir("work", sb.env), "flow-runs", "parent.json"), "utf8");
      expect(JSON.parse(record)).toEqual({ hash: expect.stringMatching(/^[a-f0-9]{64}$/), status: "passed" });
      expect(record.includes("suite-fixture-value")).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "replays a vault transfer with a password change and the same metadata",
    async () => {
      const env = suiteSecretEnv();
      let passes = true;
      const { suite, calls } = await suiteFixture(() => passes);
      const oldValue = "suite-original-fixture";
      const newValue = "suite-replacement-fixture";
      await vaultAdd(
        "work",
        "mail",
        { urls: ["https://example.test/login"], username: "fixture", password: oldValue },
        { env },
      );
      const state = identityStateDir("work", env);
      const key = join(dirname(state), "flow-runs.key");
      expect(await suite(["alpha", "--detect-flaky"], env)).toMatchObject({ code: "0", report: { passed: 1 } });
      expect(existsSync(key)).toBe(false);
      expect(calls.splice(0)).toEqual(["alpha"]);
      const args = ["alpha", "--only-changed"];
      expect(await suite(args, env)).toMatchObject({ code: "0", report: { passed: 1 } });
      const firstKey = readFileSync(key);
      expect(await suite(args, env)).toMatchObject({ code: "0", report: { skipped: 1 } });

      const metadata = vaultSite("work", "mail", env);
      const { transfer } = await vaultTransferOut("work", { env });
      transfer.sites.mail!.credential.password = newValue;
      await vaultTransferIn("work", transfer, { env });
      expect(vaultSite("work", "mail", env)).toEqual(metadata);
      expect((await readCredential("work", "mail", { env })).password === newValue).toBe(true);

      passes = false;
      expect(await suite(args, env)).toMatchObject({ code: "1", report: { failed: 1, skipped: 0 } });
      expect(calls).toEqual(["alpha", "alpha"]);
      expectMode(key, 0o600);
      expect(firstKey.length).toBe(32);
      expect(firstKey.equals(readFileSync(key))).toBe(true);
      const record = readFileSync(join(state, "flow-runs", "alpha.json"), "utf8");
      expect(JSON.parse(record)).toEqual({ hash: expect.stringMatching(/^[a-f0-9]{64}$/), status: "failed" });
      expect([oldValue, newValue].some((value) => record.includes(value))).toBe(false);
    },
  );

  it("replays after an identity is renamed with its saved inputs and run state", async () => {
    let passes = true;
    const { suite, calls } = await suiteFixture(() => passes);
    const args = ["alpha", "--only-changed"];
    expect(await suite(args)).toMatchObject({ code: "0", report: { passed: 1 } });
    renameSync(identityDir("work", sb.env), identityDir("renamed", sb.env));
    renameSync(settingsFile("work"), settingsFile("renamed"));
    renameSync(flowsFolder("work"), flowsFolder("renamed"));
    renameSync(identityStateDir("work", sb.env), identityStateDir("renamed", sb.env));
    expect(existsSync(join(identityStateDir("renamed", sb.env), "flow-runs", "alpha.json"))).toBe(true);
    passes = false;
    expect(await suite(args, {}, "renamed")).toMatchObject({ code: "1", report: { failed: 1, skipped: 0 } });
    expect(calls).toEqual(["alpha", "alpha"]);
  });
});

function suiteSecretEnv(): NodeJS.ProcessEnv {
  const helper = fakeProgram(
    sb.home,
    "suite-store",
    `const fs = require("node:fs");
const [op, key] = process.argv.slice(2);
const path = process.env.SUITE_FIXTURE_FILE;
const values = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {};
if (op === "get") {
  if (Object.hasOwn(values, key)) process.stdout.write(values[key]);
} else {
  if (op === "set") values[key] = fs.readFileSync(0, "utf8");
  if (op === "remove") delete values[key];
  fs.writeFileSync(path, JSON.stringify(values), { mode: 0o600 });
}`,
  );
  return {
    ...sb.env,
    TURNO_SECRET_STORE: `command:${helper}`,
    SUITE_FIXTURE_FILE: join(sb.home, "fixture-store.json"),
  };
}

async function suiteFixture(passes = () => true) {
  const base = await real();
  base.addIdentity("work", sb.env);
  for (const name of ["alpha", "beta", "auto-example"]) saveFlow("work", { ...FLOW, name });
  const calls: string[] = [];
  const command = cli({
    ...base,
    async replayFlow(_id, name) {
      calls.push(name);
      const ok = passes();
      return { ok, text: ok ? "Flow passed" : "A step failed" };
    },
  }).command;
  const suite = async (args: string[] = [], env: NodeJS.ProcessEnv = {}, id = "work") => {
    const io = fakeIo({ ...sb.env, ...env });
    const code = await run(command.run(["flows", "run", "--identity", id, "--json", ...args], io));
    return { code, report: io.lines.length ? JSON.parse(io.lines.join("\n")) : undefined };
  };
  return { suite, calls };
}

describe("turno-browser replay", () => {
  async function withFake() {
    const base = await real();
    base.addIdentity("work", sb.env);
    saveFlow("work");
    const calls: { id: string; flow: string; options: Record<string, unknown> }[] = [];
    const mod = {
      ...base,
      replayFlow: async (id: string, flow: string, options: Record<string, unknown>) => {
        calls.push({ id, flow, options });
        return { ok: true, text: "### Replay\n1. browser_navigate: ok" };
      },
    } as unknown as BrowserApi;
    return { mod, calls };
  }
  const input = (over: Partial<VaultInput> = {}): VaultInput => ({
    isTty: () => false,
    hidden: async () => "typed-at-prompt",
    visible: async () => "",
    stdin: async () => "",
    ...over,
  });

  it("never takes a sensitive value on the command line: a keychain: reference or the hidden prompt", async () => {
    const { mod, calls } = await withFake();
    const io = fakeIo(sb.env);
    expect(await run(replay(mod, ["work", "sign-in", "--param", "password=hunter2"], io, input()))).toMatch(
      /"password" is sensitive: pass it as --param password=keychain:<item>/,
    );
    expect(await run(replay(mod, ["work", "sign-in"], io, input()))).toMatch(
      /browser replay \(parameter password\) needs an answer; pass --param password=keychain:<item>/,
    );
    expect(calls).toHaveLength(0);
    expect(
      await run(
        replay(
          mod,
          ["work", "sign-in", "--param", "password=keychain:work-pw", "--from", "2", "--headless"],
          io,
          input(),
        ),
      ),
    ).toBe("0");
    expect(calls[0]).toEqual({
      id: "work",
      flow: "sign-in",
      options: { params: { password: "keychain:work-pw" }, from: 2, headless: true, env: sb.env },
    });
    expect(io.lines.join("\n")).toMatch(/Replay\n1\. browser_navigate: ok/);
    expect(await run(replay(mod, ["work", "sign-in"], io, input({ isTty: () => true })))).toBe("0");
    expect(calls[1]!.options.params).toEqual({ password: "typed-at-prompt" });
    expect(io.lines.join("\n")).not.toContain("typed-at-prompt");
  });

  it("exits 1 with the report on stderr when a step fails", async () => {
    const { mod } = await withFake();
    const failing = {
      ...mod,
      replayFlow: async () => ({ ok: false, text: "### Error\nStep 2 of 4 failed" }),
    } as unknown as BrowserApi;
    const io = fakeIo(sb.env);
    expect(await run(replay(failing, ["work", "sign-in", "--param", "password=keychain:x"], io, input()))).toBe("1");
    expect(io.errors.join("\n")).toMatch(/Error\nStep 2 of 4 failed/);
  });
});

describe("turno-browser traces", () => {
  const RECS = [
    {
      name: "20261118-100000-000",
      dir: "/x/recordings/20261118-100000-000",
      title: "claude-code",
      started: "2026-11-18T10:00:00.000Z",
      ended: "2026-11-18T10:05:00.000Z",
      steps: 7,
      screenshots: 6,
      traces: [
        { file: "/x/recordings/20261118-100000-000/trace-1.zip", from: 1, to: 3, bytes: 2048 },
        { file: "/x/recordings/20261118-100000-000/trace-2.zip", from: 5, to: 7, bytes: 4096 },
      ],
      discarded: 0,
      bytes: 9000,
      notes: [],
    },
  ];
  async function fake() {
    const base = await real();
    base.addIdentity("work", sb.env);
    const opened: string[] = [];
    const mod = {
      ...base,
      listRecordings: () => RECS,
      openTraceViewer: async (file: string) => {
        opened.push(file);
        return 0;
      },
    } as unknown as BrowserApi;
    return { mod, opened };
  }

  it("lists recordings and opens the last trace, or the segment asked for, with the bundled viewer", async () => {
    const { mod, opened } = await fake();
    const io = fakeIo(sb.env);
    expect(await run(traces(mod, ["work"], io))).toBe("0");
    expect(io.lines.join("\n")).toMatch(/7 steps, 6 screenshots, 2 traces/);
    expect(io.lines.join("\n")).toMatch(
      /trace 2: \/x\/recordings\/20261118-100000-000\/trace-2\.zip \(steps 5-7, 4 KB\)/,
    );
    expect(await run(traces(mod, ["work", "--open"], io))).toBe("0");
    expect(await run(traces(mod, ["work", "20261118-100000-000", "--open", "--segment", "1"], io))).toBe("0");
    expect(opened).toEqual([RECS[0]!.traces[1]!.file, RECS[0]!.traces[0]!.file]);
    expect(io.errors.join("\n")).toMatch(/patchright-core[/\\]cli\.js show-trace --host 127\.0\.0\.1 --port 0/);
    expect(io.errors.join("\n")).not.toMatch(/npx/);
    expect(await run(traces(mod, ["work", "--open", "--segment", "3"], io))).toMatch(/--segment takes 1 to 2/);
    const json = fakeIo(sb.env);
    await traces(mod, ["work", "--json"], json);
    expect(JSON.parse(json.lines.join("\n"))[0]).toMatchObject({ name: "20261118-100000-000", steps: 7 });
  });
});
