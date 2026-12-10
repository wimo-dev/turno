#!/usr/bin/env node
// How much the changes after an action weigh on forms, against the whole page and a line diff.
//
//   pnpm build && node bench/browser/delta-forms.mjs
//   node bench/browser/delta-forms.mjs --dist ../turno-main/packages/browser/dist   # another build
//
// Three local pages, each driven step by step with Playwright (no MCP server): the fixture form
// (fill, select, check, submit), the fixture page of toggles (six clicks) and a long form of 20
// questions that validates each field as the focus leaves it (typing into each, a checkbox, a
// button). After every step it takes the compact snapshot and the delta against the one before
// (`snapshotDelta`), and counts:
//
//   fallback   steps whose delta is more than half the page: the server sends the page whole
//   sent       characters the model gets over the steps, a fallback counting as the whole page
//   unified    the same for a unified line diff with one line of context (what a generic diff
//              would send), as the baseline a delta should beat
//   whole      characters if every step sent the whole page
//
// --dist picks the build whose snapshot-compact.js and snapshot-delta.js are measured, so a
// before and after comes from two checkouts.

import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { startSite } from "./lib/fixtures.mjs";

const { values } = parseArgs({ options: { dist: { type: "string" } } });
const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(values.dist ?? join(here, "..", "..", "packages", "browser", "dist"));
const snap = await import(pathToFileURL(join(dist, "snapshot-compact.js")).href);
const delta = await import(pathToFileURL(join(dist, "snapshot-delta.js")).href);
// The patchright-core the browser package itself loads.
const pkg = join(here, "..", "..", "packages", "browser", "package.json");
const { chromium } = createRequire(pkg)("patchright-core");

/** A unified line diff's size: changed lines and one line of context around each, two characters a line more. */
function unifiedSize(a, b) {
  const x = a.split("\n");
  const y = b.split("\n");
  const n = x.length;
  const m = y.length;
  const common = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      common[i][j] = x[i] === y[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) ops.push([" ", y[j++], i++]);
    else if (j < m && (i >= n || common[i][j + 1] >= common[i + 1][j])) ops.push(["+", y[j++]]);
    else ops.push(["-", x[i++]]);
  }
  const keep = new Set();
  ops.forEach((o, k) => {
    if (o[0] !== " ") for (let d = -1; d <= 1; d++) keep.add(k + d);
  });
  let size = 0;
  ops.forEach((o, k) => {
    if (keep.has(k)) size += o[1].length + 2;
  });
  return size;
}

const longForm = `<!doctype html><title>Quote</title><main><h1>Request a quote</h1><p id="progress" role="status">0 of 20 answered</p><form id="f">${Array.from(
  { length: 20 },
  (_, i) =>
    `<div class="row"><label>Question ${i + 1} <input name="q${i}" autocomplete="off"></label><span class="err" id="e${i}"></span></div>`,
).join(
  "",
)}<label><input type="checkbox" name="ok"> I confirm</label><button type="button" id="go">Get quote</button></form><p id="out"></p></main><script>
const f = document.getElementById('f');
f.addEventListener('input', () => { const n = [...f.querySelectorAll('input[name^=q]')].filter((i) => i.value).length; document.getElementById('progress').textContent = n + ' of 20 answered'; });
f.addEventListener('focusout', (e) => { const i = e.target; if (i.name && i.name.startsWith('q')) document.getElementById('e' + i.name.slice(1)).textContent = i.value.length < 3 ? 'Too short' : ''; });
document.getElementById('go').onclick = () => { document.getElementById('out').textContent = 'Your quote: $1,234.00'; };
</script>`;

const site = await startSite();
const scenarios = [
  {
    name: "form",
    open: (p) => p.goto(`${site.url}/form`),
    steps: (p) => [
      () => p.fill("input[name=name]", "Ada Lovelace"),
      () => p.fill("input[name=email]", "ada@example.test"),
      () => p.selectOption("select[name=plan]", "team"),
      () => p.check("input[value=phone]"),
      () => p.check("input[name=terms]"),
      () => p.click("button"),
    ],
  },
  {
    name: "clicks",
    open: (p) => p.goto(`${site.url}/clicks`),
    steps: (p) => Array.from({ length: 6 }, (_, i) => () => p.click(`.toggle >> nth=${i}`)),
  },
  {
    name: "long form",
    open: (p) => p.setContent(longForm),
    steps: (p) => [
      ...Array.from({ length: 20 }, (_, i) => async () => {
        await p.click(`input[name=q${i}]`);
        await p.keyboard.type(i % 5 === 4 ? "ab" : `answer ${i + 1}`);
      }),
      () => p.check("input[name=ok]"),
      () => p.click("#go"),
    ],
  },
];

const browser = await chromium.launch({ channel: "chrome", headless: true });
const rows = [];
try {
  for (const s of scenarios) {
    const page = await browser.newPage();
    await s.open(page);
    const shot = async () => snap.compactSnapshot(await page.ariaSnapshot({ mode: "ai" }));
    let prev = await shot();
    const r = { steps: 0, fallback: 0, unifiedFallback: 0, sent: 0, unified: 0, whole: 0 };
    for (const step of s.steps(page)) {
      await step();
      await page.waitForTimeout(150);
      const now = await shot();
      const d = delta.snapshotDelta(prev, now);
      const size = d ? d.text.length : 0;
      const u = unifiedSize(prev, now);
      const fallback = d ? size > now.length / 2 : false;
      r.steps++;
      r.whole += now.length;
      if (fallback) r.fallback++;
      if (u > now.length / 2) r.unifiedFallback++;
      r.sent += fallback ? now.length : size;
      r.unified += u > now.length / 2 ? now.length : u;
      prev = now;
    }
    rows.push({
      page: s.name,
      fallback: `${r.fallback}/${r.steps}`,
      sent: r.sent,
      "unified fallback": `${r.unifiedFallback}/${r.steps}`,
      unified: r.unified,
      whole: r.whole,
    });
    await page.close();
  }
} finally {
  await browser.close();
  await site.close();
}
console.log(`build: ${dist}`);
console.table(rows);
process.exit(0);
