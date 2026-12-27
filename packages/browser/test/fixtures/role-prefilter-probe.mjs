// Runs role queries on pages in a real Google Chrome and prints which elements each one finds, as
// data-k numbers. With PROBE_PATCHED=1 the driver loads with the role-prefilter patch applied, the
// way turno-browser's own entry points load it. Arguments: the package's dist folder and a JSON
// file of { pages: [{ html, queries: [{ role, name?, regex?, flags?, exact?, includeHidden? }] }] }.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, input] = process.argv.slice(2);
const { driverHookState, installDriverHook } = await import(pathToFileURL(join(dist, "driver-patches", "hook.js")).href);
const { DRIVER_PATCHES } = await import(pathToFileURL(join(dist, "driver-patches", "index.js")).href);
if (process.env.PROBE_PATCHED === "1") installDriverHook(DRIVER_PATCHES.filter((p) => p.id === "role-prefilter"));
const require = createRequire(join(dist, "..", "package.json"));
const { chromium } = require("patchright-core");

const { pages } = JSON.parse(readFileSync(input, "utf8"));
const browser = await chromium.launch({ channel: "chrome", headless: true });
const out = { patch: driverHookState().outcomes, pages: [] };
try {
  const page = await browser.newPage();
  for (const { html, queries } of pages) {
    await page.setContent(html);
    // Numbers every element, those in open shadow trees too, so results compare across runs.
    await page.evaluate(() => {
      let k = 0;
      const visit = (root) => {
        for (const e of root.querySelectorAll("*")) {
          e.setAttribute("data-k", String(k++));
          if (e.shadowRoot) visit(e.shadowRoot);
        }
      };
      visit(document);
    });
    const results = [];
    for (const q of queries) {
      const options = {};
      if (q.name !== undefined) options.name = q.regex ? new RegExp(q.name, q.flags ?? "") : q.name;
      if (q.exact !== undefined) options.exact = q.exact;
      if (q.includeHidden !== undefined) options.includeHidden = q.includeHidden;
      const found = await page.getByRole(q.role, options).evaluateAll((els) => els.map((e) => e.getAttribute("data-k")));
      results.push(found.join(","));
    }
    out.pages.push(results);
  }
} finally {
  await browser.close();
}
process.stdout.write(JSON.stringify(out));
