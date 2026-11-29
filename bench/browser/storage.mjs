#!/usr/bin/env node
// What the fixed work after every browser call costs on an identity with many cookies, and how
// long a result waits for the challenge check of the page it ended on.
//
//   pnpm build && pnpm bench:storage                       # 0, 1,000 and 5,000 cookies
//   pnpm bench:storage --cookies 0,2000,10000 --calls 30   # other counts, more calls each
//   pnpm bench:storage --json --out results.json
//
// After every browser call the server reads every cookie of the context and the page's web
// storage, and hands the values its mask rule keeps to the redactor (StorageGuard.refresh), which
// then scans every result for them. A call that ends on a page that just loaded also waits, up
// to 2 s, for that page's challenge check: the page's HTML (page.content()) run through the
// challenge classifier. For each cookie count this starts the built turno-browser-mcp on a
// throwaway identity in a throwaway HOME (headless), seeds the cookies with
// browser_run_code_unsafe (context.addCookies, ten per site, a third of them long random values
// the mask rule keeps), and times:
//
//   call       browser_tabs list, a call with no browser work of its own, so its wall time is
//              mostly the fixed per-call work (median)
//   read       context.cookies() alone, timed inside the server process (ten in a row, as the
//              code there has only a millisecond clock): the read part
//   mask       StorageGuard.refresh from the build on the same cookies, in this process: the
//              rule and redactor part, cold (first) and warm (median)
//   challenge  page.content() timed the same way inside the server, on the blank page and the 400-row
//              catalog, plus the classifier on that HTML from the build; the wait is the sum,
//              capped at 2 s
//
// Nothing outside the throwaway HOME is read or written.

import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { startSite } from "./lib/fixtures.mjs";
import { DEFAULT_BIN, buildVersions, startServer, warmUp } from "./lib/server.mjs";
import { median } from "./lib/stats.mjs";

const { values } = parseArgs({
  options: {
    cookies: { type: "string", default: "0,1000,5000" },
    calls: { type: "string", default: "15" },
    json: { type: "boolean", default: false },
    out: { type: "string" },
  },
});

const counts = values.cookies.split(",").map(Number);
const calls = Number(values.calls);
if (counts.some((n) => !Number.isInteger(n) || n < 0 || n > 50_000) || !Number.isInteger(calls) || calls < 3) {
  process.stderr.write("storage: --cookies takes whole numbers up to 50,000 and --calls at least 3\n");
  process.exit(2);
}

const dist = (m) => import(pathToFileURL(join(dirname(DEFAULT_BIN), "..", m)).href);
const { StorageGuard } = await dist("storage-guard.js");
const { Redactor } = await dist("redact.js");
const { classifyChallenge } = await dist("detectors.js");

const CHALLENGE_WAIT_MS = 2000;
const textOf = (res) => (res?.content ?? []).map((c) => c.text ?? "").join("\n");
const log = (msg) => process.stderr.write(`${msg}\n`);

/** `n` cookies over n/10 sites; every third value is a long random token the mask rule keeps. */
function makeCookies(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const secret = i % 3 === 0;
    out.push({
      name: secret ? `session_${i}` : `pref_${i}`,
      value: secret ? randomBytes(24).toString("base64url") : `v${i % 7}`,
      domain: `.site-${Math.floor(i / 10)}.example`,
      path: "/",
      expires: Math.floor(Date.now() / 1000) + 86_400,
      httpOnly: i % 2 === 0,
      secure: true,
      sameSite: "Lax",
    });
  }
  return out;
}

/** Runs Playwright code in the server and returns the value it returned. */
async function inServer(client, code) {
  const res = await client.callTool({ name: "browser_run_code_unsafe", arguments: { code } });
  const text = textOf(res);
  if (res.isError) throw new Error(`browser_run_code_unsafe failed: ${text.split("\n").slice(0, 3).join(" ")}`);
  const line = /### Result\n(.*)\n/.exec(text)?.[1];
  if (line === undefined) throw new Error(`no result in: ${text.slice(0, 200)}`);
  return JSON.parse(line);
}

async function timed(fn) {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

const round1 = (x) => Math.round(x * 10) / 10;

async function measure(n, site) {
  const server = await startServer({ name: "default" });
  try {
    await warmUp(server.client, `${site.url}/blank`);
    const cookies = makeCookies(n);
    // In chunks, so one call's arguments stay small.
    for (let i = 0; i < cookies.length; i += 1000) {
      const chunk = JSON.stringify(cookies.slice(i, i + 1000));
      await inServer(server.client, `async (page) => { await page.context().addCookies(${chunk}); return true; }`);
    }
    const seen = await inServer(server.client, "async (page) => (await page.context().cookies()).length");
    const tabs = () => server.client.callTool({ name: "browser_tabs", arguments: { action: "list" } });
    const callMs = [];
    for (let i = 0; i < calls; i++) callMs.push(await timed(tabs));
    const readMs = [];
    for (let i = 0; i < Math.min(calls, 10); i++) {
      readMs.push(
        await inServer(
          server.client,
          "async (page) => { const t = Date.now(); for (let i = 0; i < 10; i++) await page.context().cookies(); return (Date.now() - t) / 10; }",
        ),
      );
    }
    const guard = new StorageGuard(new Redactor());
    const fake = { cookies: async () => cookies };
    const maskFirst = await timed(() => guard.refresh(fake, undefined));
    const maskMs = [];
    for (let i = 0; i < calls; i++) maskMs.push(await timed(() => guard.refresh(fake, undefined)));
    const challenge = {};
    for (const path of ["/blank", "/catalog"]) {
      await server.client.callTool({ name: "browser_navigate", arguments: { url: `${site.url}${path}` } });
      const contentMs = [];
      let bytes = 0;
      for (let i = 0; i < 5; i++) {
        const r = await inServer(
          server.client,
          "async (page) => { let h = ''; const t = Date.now(); for (let i = 0; i < 10; i++) h = await page.content(); return { ms: (Date.now() - t) / 10, bytes: h.length }; }",
        );
        contentMs.push(r.ms);
        bytes = r.bytes;
      }
      // The classifier runs here on the page as served (a result would cut the page's HTML short).
      const html = await (await fetch(`${site.url}${path}`)).text();
      const classifyMs = [];
      for (let i = 0; i < 5; i++) classifyMs.push(await timed(async () => classifyChallenge(html)));
      const content = median(contentMs);
      const classify = median(classifyMs);
      challenge[path.slice(1)] = {
        htmlBytes: bytes,
        contentMs: round1(content),
        classifyMs: round1(classify),
        waitMs: round1(Math.min(CHALLENGE_WAIT_MS, content + classify)),
      };
    }
    return {
      cookies: n,
      cookiesSeen: seen,
      call: { medianMs: round1(median(callMs)) },
      read: { medianMs: round1(median(readMs)) },
      mask: { firstMs: round1(maskFirst), medianMs: round1(median(maskMs)) },
      challenge,
    };
  } finally {
    await server.stop();
  }
}

const startedAt = new Date();
const site = await startSite();
const rows = [];
try {
  for (const n of counts) {
    log(`storage: ${n.toLocaleString("en-US")} cookies`);
    rows.push(await measure(n, site));
  }
} finally {
  await site.close();
}

const report = {
  version: 1,
  kind: "turno-browser-storage",
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  machine: {
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model ?? "unknown",
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
  },
  node: process.version,
  versions: buildVersions(DEFAULT_BIN),
  calls,
  rows,
};
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
if (values.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const fmt = (x) => (Number.isFinite(x) ? x.toFixed(1) : "-");
  console.log(`\nturno-browser ${report.versions.turnoBrowser ?? "?"}, headless, ms (medians of ${calls} calls):\n`);
  const table = [["COOKIES", "CALL", "READ", "MASK 1st", "MASK", "CHECK blank", "CHECK catalog"]];
  for (const r of rows)
    table.push([
      r.cookies.toLocaleString("en-US"),
      fmt(r.call.medianMs),
      fmt(r.read.medianMs),
      fmt(r.mask.firstMs),
      fmt(r.mask.medianMs),
      fmt(r.challenge.blank.waitMs),
      fmt(r.challenge.catalog.waitMs),
    ]);
  const widths = table[0].map((_, i) => Math.max(...table.map((r) => String(r[i]).length)));
  console.log(
    table
      .map((r) =>
        r
          .map((c, i) => String(c).padEnd(widths[i]))
          .join("  ")
          .trimEnd(),
      )
      .join("\n"),
  );
  console.log(
    "\nCALL: browser_tabs list, end to end. READ: context.cookies() in the server. MASK: StorageGuard.refresh on the same cookies. CHECK: the challenge check a result waits for after a load (page.content() and the classifier, capped at 2 s).",
  );
}
