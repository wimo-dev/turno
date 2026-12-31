#!/usr/bin/env node
// The release's smoke test, the only test between the packed tarballs and npm (release.yml's
// smoke jobs). It runs the turno-browser that npm installed into <prefix> from those tarballs,
// never the workspace's build, in a throwaway HOME, against the bench's local fixture pages
// (bench/browser/lib/fixtures.mjs) on 127.0.0.1 and localhost:
//   node scripts/release-smoke.mjs <prefix> start      the CLI and the MCP server start
//   node scripts/release-smoke.mjs <prefix> critical   navigate, snapshot, read, type, click, login
//   node scripts/release-smoke.mjs <prefix> native     turno-input came with turno-browser and checks out
//                                                     (when release/plan.json has turno-browser or them)
// Login reads an invented credential from a vault kept in files of the throwaway HOME, through a
// secret helper (TURNO_SECRET_STORE=command:), never from a Keychain or the Secret Service. The
// expected version is packages/browser/package.json of the checkout, the version commit.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { startSite } from "../bench/browser/lib/fixtures.mjs";
import { refOf } from "../bench/browser/lib/tasks.mjs";

const [prefixArg, mode] = process.argv.slice(2);
if (!prefixArg || !["start", "critical", "native"].includes(mode)) {
  console.error("usage: node scripts/release-smoke.mjs <prefix> start|critical|native");
  process.exit(2);
}
const prefix = resolve(prefixArg);
const pkgDir = join(prefix, "lib", "node_modules", "turno-browser");
const version = JSON.parse(readFileSync("packages/browser/package.json", "utf8")).version;
const USER = "smoke.user@example.test";
const PASSWORD = "Smoke pa55 value";
/** A secret helper that keeps each item in a file of $SMOKE_SECRETS_DIR, named by the hex of its name. */
const HELPER = `#!/bin/sh
f="$SMOKE_SECRETS_DIR/$(printf %s "$2" | od -An -tx1 | tr -d ' \\n')"
case "$1" in get) cat "$f" 2>/dev/null; exit 0 ;; set) cat > "$f" ;; remove) rm -f "$f" ;; *) exit 1 ;; esac
`;

const home = realpathSync(mkdtempSync(join(tmpdir(), "turno-release-smoke-")));
const secrets = join(home, "secrets");
mkdirSync(secrets);
writeFileSync(join(home, "helper"), HELPER);
chmodSync(join(home, "helper"), 0o700);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  TMPDIR: process.env.TMPDIR ?? tmpdir(),
  TURNO_NO_UPDATE_CHECK: "1",
  TURNO_SECRET_STORE: `command:${join(home, "helper")}`,
  SMOKE_SECRETS_DIR: secrets,
};
const bin = (name) => join(prefix, "bin", name);
const cli = (...args) => execFileSync(bin("turno-browser"), args, { env, encoding: "utf8", timeout: 60_000 }).trim();

/** The installed server on stdio, through the MCP SDK that npm installed with it. */
async function connect() {
  const require = createRequire(join(pkgDir, "package.json"));
  const sdk = (p) => import(pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${p}`)).href);
  const { Client } = await sdk("client/index.js");
  const { StdioClientTransport } = await sdk("client/stdio.js");
  const transport = new StdioClientTransport({
    command: bin("turno-browser-mcp"),
    args: ["--identity", "smoke", "--headless"],
    env,
    cwd: home,
    stderr: "inherit",
  });
  const client = new Client({ name: "turno-release-smoke", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

/** Calls a tool; a tool error throws with its first lines. */
async function must(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
  const text = (res.content ?? []).map((c) => c.text ?? "").join("\n");
  if (res.isError) throw new Error(`${name} failed: ${text.split("\n").slice(0, 3).join(" ")}`);
  console.log(`ok ${name}`);
  return text;
}

async function start() {
  const printed = cli("--version");
  if (printed !== `turno-browser ${version}`) throw new Error(`--version printed "${printed}", not ${version}`);
  console.log(`ok ${printed}`);
  const client = await connect();
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const tool of [
      "browser_navigate",
      "browser_snapshot",
      "browser_read",
      "browser_click",
      "browser_type",
      "browser_login",
    ])
      if (!names.includes(tool)) throw new Error(`the server does not list ${tool}`);
    console.log(`ok the server started with ${names.length} tools`);
  } finally {
    await client.close();
  }
}

async function critical() {
  cli("add", "smoke");
  const site = await startSite();
  const vault = await import(pathToFileURL(join(pkgDir, "dist", "vault.js")).href);
  await vault.vaultAdd("smoke", "local", { urls: [`${site.url}/login`], username: USER, password: PASSWORD }, { env });
  const client = await connect();
  try {
    // The form on the other origin: browser_login refuses an origin a script of the agent ran on.
    await must(client, "browser_navigate", { url: `${site.altUrl}/form` });
    const snap = await must(client, "browser_snapshot");
    await must(client, "browser_type", { target: refOf(snap, "textbox", "Full name"), text: "Smoke Test" });
    await must(client, "browser_click", { target: refOf(snap, "checkbox", "I accept the terms") });
    await must(client, "browser_click", { target: refOf(snap, "button", "Create account") });
    await must(client, "browser_wait_for", { text: "Account created for Smoke Test" });
    const read = await must(client, "browser_read");
    if (!read.includes("Account created for Smoke Test")) throw new Error("browser_read did not show the result");
    const form = site.submissions.form;
    if (form?.name !== "Smoke Test" || form?.terms !== true) throw new Error(`the form sent ${JSON.stringify(form)}`);
    await must(client, "browser_navigate", { url: `${site.url}/login` });
    await must(client, "browser_login", { site: "local" });
    await must(client, "browser_wait_for", { text: "Signed in" });
    if (!isDeepStrictEqual(site.submissions.login, { user: USER, password: PASSWORD }))
      throw new Error("the sign-in page did not receive the vault's credential");
    console.log("ok signed in with the vault's credential");
  } finally {
    await client.close();
    await site.close();
  }
}

/**
 * The native package of this machine came with turno-browser as an optional dependency, and the
 * installed turno-browser allows its binary: same version, the digest its native.json records.
 * Running it needs an X display, which the runner has not; the native job checked the build.
 */
async function native() {
  const plan = JSON.parse(readFileSync("release/plan.json", "utf8"));
  if (!plan.some((p) => p.name === "turno-browser" || p.name.startsWith("turno-browser-native-"))) {
    console.log("ok neither turno-browser nor a native package in this release");
    return;
  }
  const { nativeAddon, nativeHelper } = await import(pathToFileURL(join(pkgDir, "dist", "native.js")).href);
  const helper = nativeHelper();
  if (helper.state !== "ok") throw new Error(`turno-input is ${helper.state}: ${helper.reason}`);
  if (helper.version !== version) throw new Error(`turno-input ${helper.version} is not ${version}`);
  console.log(`ok turno-input ${helper.version} (${helper.target}) at ${helper.path}, sha256 ${helper.sha256}`);
  // The captcha addon this install carries: found where npm put the package, and loaded by the
  // same loader the tools use. A release that shipped an addon which does not load, or that the
  // loader cannot find, fails here instead of reaching npm and falling back to the twins.
  const addon = nativeAddon();
  if (addon.state === "absent" && /records no turno-native digest/.test(addon.reason)) {
    console.log(`ok this turno-browser build records no captcha addon (${addon.reason})`);
    return;
  }
  if (addon.state !== "ok") throw new Error(`the captcha addon is ${addon.state}: ${addon.reason}`);
  // The tools' own loader, told to take nothing but the package's copy, so this is the path an
  // install runs and not a working tree's build.
  const core = await import(pathToFileURL(join(pkgDir, "dist", "native-core.js")).href);
  core.loadPlanners({ packageOnly: true });
  if (core.plannerSource() !== "native")
    throw new Error(`the captcha addon did not load: ${core.plannerReason() ?? "the twins were used"}`);
  console.log(`ok captcha addon ${addon.version} (${addon.target}) at ${addon.path}, sha256 ${addon.sha256}, loaded`);
}

try {
  await (mode === "start" ? start() : mode === "native" ? native() : critical());
  console.log(`release smoke (${mode}): turno-browser ${version} passed`);
} catch (error) {
  console.error(`release smoke (${mode}): ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
