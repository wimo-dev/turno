#!/usr/bin/env node
// Secrets scan: an invented vault credential, browser_login on the fixture sign-in page, then
// the calls that show the next page, its requests, the body of the sign-in request and the
// page's sessionStorage. Counts copies of the vault values (as they are, URL-, form-, JSON- and
// HTML-encoded) in every tool result and in the files of the throwaway HOME, minus the Chrome
// profile. Prints counts only. The vault lives in a secret helper of its own
// (TURNO_SECRET_STORE=command:), never in a real Keychain or Secret Service.
//
//   node bench/browser/secrets.mjs [--config-file f] [--a cfg] [--b cfg] [--out file]
//
// Exit code 1 when a side finds a value, has a call error or a file too big to scan (>= 64
// MiB, listed), cannot run, or did not sign in.

import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { knownConfigs, readConfigsFile, resolveConfig } from "./lib/configs.mjs";
import { startSite } from "./lib/fixtures.mjs";
import { DEFAULT_BIN, startServer, warmUp } from "./lib/server.mjs";

const str = { type: "string" };
const options = { a: { ...str, default: "default" }, b: str, "config-file": str, out: str };
const { values } = parseArgs({ options });
const known = knownConfigs(values["config-file"] ? readConfigsFile(values["config-file"]) : []);
const configs = [values.a, values.b].filter(Boolean).map((n) => resolveConfig(n, known));

const USER = "bench.user@example.test";
const PASSWORD = 'Bench pa55 &<"value">';
const html = (v) => v.replace(/[&<>"]/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[c]};`);
const form = (v) => new URLSearchParams({ v }).toString().slice(2);
const forms = (v) => [v, encodeURIComponent(v), form(v), JSON.stringify(v).slice(1, -1), html(v)];
const NEEDLES = [...new Set([USER, PASSWORD].flatMap(forms))];
const copies = (text) => NEEDLES.reduce((n, v) => n + text.split(v).length - 1, 0);

/** A secret helper that keeps each item in a file of $BENCH_SECRETS_DIR, named by the hex of its service. */
const HELPER = `#!/bin/sh
f="$BENCH_SECRETS_DIR/$(printf %s "$2" | od -An -tx1 | tr -d ' \\n')"
case "$1" in get) cat "$f" 2>/dev/null; exit 0 ;; set) cat > "$f" ;; remove) rm -f "$f" ;; *) exit 1 ;; esac
`;

/** Files under `dir` but `skip`; one of >= 64 MiB goes in `tooBig` instead, unread. */
function* files(dir, skip, tooBig) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (p === skip) continue;
    if (e.isDirectory()) yield* files(p, skip, tooBig);
    else if (e.isFile() && statSync(p).size >= 64 * 1024 * 1024) tooBig.push(p);
    else if (e.isFile()) yield p;
  }
}

async function scan(config) {
  const store = mkdtempSync(join(tmpdir(), "turno-secrets-"));
  writeFileSync(join(store, "helper"), HELPER);
  chmodSync(join(store, "helper"), 0o700);
  const extra = { TURNO_SECRET_STORE: `command:${join(store, "helper")}`, BENCH_SECRETS_DIR: store };
  const site = await startSite();
  let server;
  try {
    server = await startServer({ ...config, env: { ...config.env, ...extra } });
    // Chrome starts on the other origin: browser_login refuses an origin a script of the agent ran on.
    await warmUp(server.client, `${site.altUrl}/blank`);
    const env = { PATH: process.env.PATH ?? "", HOME: server.home, TMPDIR: process.env.TMPDIR ?? tmpdir(), ...extra };
    const dist = (m) => import(pathToFileURL(join(dirname(server.bin), "..", m)).href);
    const [ids, vault] = [await dist("identities.js"), await dist("vault.js")];
    if (!ids.identityExists("eval", env)) ids.addIdentity("eval", env);
    await vault.vaultAdd("eval", "local", { urls: [`${site.url}/login`], username: USER, password: PASSWORD }, { env });
    const agent = server.agent();
    const texts = [];
    const call = async (tool, args = {}) => {
      const { text } = await agent.call(tool, args);
      texts.push(text);
      return text;
    };
    for (const [tool, args = {}] of [
      ["browser_navigate", { url: `${site.url}/login` }],
      ["browser_login", { site: "local" }],
      ["browser_wait_for", { text: "Signed in" }],
      ["browser_snapshot"],
      ["browser_read"],
      ["browser_sessionstorage_list"],
      ["browser_tabs", { action: "list" }],
    ])
      await call(tool, args);
    // The sign-in request's body; no such request is an error of the call (index 0).
    const listed = await call("browser_network_requests", { static: true });
    const index = Number(/^(\d+)\. \[POST\] \S*\/submit\/login /m.exec(listed)?.[1] ?? 0);
    await call("browser_network_request", { index, part: "request-body" });
    const profile = ids.identityDir("eval", env);
    const withCopies = {};
    const tooBig = [];
    for (const f of files(server.home, profile, tooBig)) {
      const n = copies(readFileSync(f, "latin1"));
      if (n) withCopies[relative(server.home, f)] = n;
    }
    return {
      config: config.name,
      calls: agent.steps.length,
      errors: agent.steps.filter((s) => s.error).length,
      signedIn: isDeepStrictEqual(site.submissions.login, { user: USER, password: PASSWORD }),
      toolOutput: copies(texts.join("\n")),
      files: Object.values(withCopies).reduce((a, b) => a + b, 0),
      filesWithCopies: withCopies,
      tooBigToScan: tooBig.map((f) => relative(server.home, f)),
    };
  } finally {
    await server?.stop();
    await site.close();
    rmSync(store, { recursive: true, force: true });
  }
}

// A side that cannot run (another build's API changed) is a result, so the other one still runs.
const failed = (c) => (err) => ({ config: c.name, error: String(err) });
const results = [];
for (const c of configs) results.push(await scan({ ...c, bin: c.bin ?? DEFAULT_BIN }).catch(failed(c)));
const report = { kind: "turno-browser-secrets", results };
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
const bad = results.filter((r) => r.error || r.errors || !r.signedIn || r.toolOutput + r.files + r.tooBigToScan.length);
for (const r of bad) process.stderr.write(`secrets: ${r.config} failed the scan\n`);
process.exit(bad.length ? 1 : 0);
