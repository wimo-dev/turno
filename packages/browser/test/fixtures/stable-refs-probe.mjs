// Reads a page in a real Google Chrome ten times while it inserts, removes, reorders and renames
// elements between reads, and prints the refs each read gave, what old refs find, and the size of
// each read as the changes SnapshotTracker would send. With PROBE_PATCHED=1 the driver loads with
// the stable-refs patch applied, the way turno-browser's own entry points load it. Argument: the
// package's dist folder. Pages are served on 127.0.0.1; the iframe comes from localhost, another
// site, so it runs in a process of its own when Chrome isolates sites.
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist] = process.argv.slice(2);
const { driverHookState, installDriverHook } = await import(pathToFileURL(join(dist, "driver-patches", "hook.js")).href);
const { DRIVER_PATCHES } = await import(pathToFileURL(join(dist, "driver-patches", "index.js")).href);
const { SnapshotTracker } = await import(pathToFileURL(join(dist, "page.js")).href);
if (process.env.PROBE_PATCHED === "1") installDriverHook(DRIVER_PATCHES.filter((p) => p.id === "stable-refs"));
const require = createRequire(join(dist, "..", "package.json"));
const { chromium } = require("patchright-core");

// Each button counts its clicks in an attribute, which every script world can read.
const COUNT = `<script>document.addEventListener("click", (e) => {
  const b = e.composedPath().find((n) => n.tagName === "BUTTON");
  if (b) b.setAttribute("data-clicks", String(Number(b.getAttribute("data-clicks") || 0) + 1));
}, true);</script>`;
const MAIN = `<!doctype html><title>Shop</title><h1>Shop</h1>
<div id="list"><button id="a">Alpha</button><button id="b">Beta</button><button id="c">Gamma</button></div>
<button id="cart">Cart (0)</button><button id="toggle">Follow</button><button id="mover">Move me</button>
<div id="host"></div>
<iframe id="same" title="Same site" srcdoc="<p>Same site</p>"></iframe>
<iframe id="f" title="Store frame" src="http://localhost:PORT/frame"></iframe>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<button id="s">Shadow (0)</button>';</script>
${COUNT}`;
const FRAME = `<!doctype html><title>Frame</title><button id="fb">Frame (0)</button>
<p id="note"><button id="other">Other</button></p>${COUNT}`;
// The page a navigation leads to, with as many buttons as the first page gave refs, and a part.
const SECOND = `<!doctype html><title>Second</title><h1>Second</h1><div id="part"><button>Part</button></div>
${Array.from({ length: 40 }, (_, i) => `<button>B${i + 1}</button>`).join("")}
<iframe title="Store frame" src="http://localhost:PORT/frame"></iframe>${COUNT}`;
const FRAME_NEXT = `<!doctype html><title>Next</title>${Array.from({ length: 5 }, (_, i) => `<button>N${i + 1}</button>`).join("")}`;

// Documents a frame goes through while snapshots overlap: every button name says its document.
const STEP = (k) =>
  `<!doctype html><title>Step ${k}</title>${[1, 2, 3, 4].map((i) => `<button>D${k}-b${i}</button>`).join("")}`;

const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  const step = /^\/d(\d+)$/.exec(req.url);
  // A short, varying delay widens the time a navigation and the snapshots overlap.
  if (step) return setTimeout(() => res.end(STEP(step[1])), (Number(step[1]) * 7) % 40);
  const pages = { "/frame": FRAME, "/frame2": FRAME_NEXT, "/b": SECOND };
  res.end((pages[req.url] ?? MAIN).replace("PORT", String(server.address().port)));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

/** Every ref a snapshot shows, with `prefix` only those of one frame (`f3`, or `` for e1). */
function allRefs(snapshot, prefix) {
  const out = [];
  for (const m of snapshot.matchAll(/\[ref=((f\d+)?e\d+)\]/g)) if (prefix === undefined || (m[2] ?? "") === prefix) out.push(m[1]);
  return out;
}
const prefixOf = (ref) => ref.replace(/e\d+$/, "");

/** name -> ref of every element line with a ref (names are unique on these pages). */
function refs(snapshot) {
  const out = {};
  for (const m of snapshot.matchAll(/- (\w+) "([^"]+)"(?: \[[^\]]*\])*? \[ref=((?:f\d+)?e\d+)\]/g)) out[m[2]] = m[3];
  return out;
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const out = {
  patch: driverHookState().outcomes,
  reads: [],
  removed: [],
  finds: {},
  sizes: [],
  roleChange: {},
  adopted: {},
  navigation: {},
  reload: {},
  frameNavigation: {},
};
/** Every ref the first page's full snapshots gave, in the page and its frames. */
const firstDocument = new Set();
try {
  const page = await browser.newPage();
  const url = `http://127.0.0.1:${port}/`;
  await page.goto(url);
  const frame = () => page.frames().find((f) => f.url().endsWith("/frame"));
  await page.waitForFunction(() => document.querySelector("iframe")?.contentWindow);
  while (!frame()) await new Promise((r) => setTimeout(r, 50));
  await frame().waitForSelector("#fb");
  const read = async () => {
    const snapshot = await page.ariaSnapshot({ mode: "ai" });
    out.reads.push(refs(snapshot));
    for (const ref of allRefs(snapshot)) firstDocument.add(ref);
    return snapshot;
  };
  const count = (ref) => page.locator(`aria-ref=${ref}`).count();
  const resolves = async (ref) => {
    try {
      await page.locator(`aria-ref=${ref}`).normalize();
      return true;
    } catch {
      return false;
    }
  };

  await read();
  for (let round = 1; round <= 10; round++) {
    await page.evaluate((r) => {
      const list = document.getElementById("list");
      const added = document.createElement("button");
      added.id = `n${r}`;
      added.textContent = `New ${r}`;
      list.prepend(added);
      if (r === 1) document.getElementById("b").remove();
      document.getElementById(`n${r - 2}`)?.remove();
      list.prepend(list.lastElementChild);
      document.getElementById("cart").textContent = `Cart (${r})`;
      document.getElementById("host").shadowRoot.getElementById("s").textContent = `Shadow (${r})`;
    }, round);
    await frame().evaluate((r) => {
      document.getElementById("fb").textContent = `Frame (${r})`;
    }, round);
    await read();
  }
  // Refs of the elements removed during the rounds: Beta and New 1 to New 8.
  const first = out.reads[0];
  const all = Object.assign({}, ...out.reads);
  for (const name of ["Beta", ...Array.from({ length: 8 }, (_, i) => `New ${i + 1}`)]) {
    const ref = name === "Beta" ? first.Beta : out.reads[Number(name.slice(4))][name];
    out.removed.push({ name, ref, count: await count(ref), resolves: await resolves(ref) });
  }
  out.allRefs = all;

  // A read of part of the page, and of part of the frame: the last snapshot of each then knows
  // only that part, without the buttons clicked below.
  await page.locator("#list").ariaSnapshot({ mode: "ai" });
  await frame().locator("#note").ariaSnapshot({ mode: "ai" });
  for (const [name, id, inFrame] of [
    ["Cart (0)", "cart", false],
    ["Alpha", "a", false],
    ["Shadow (0)", "s", false],
    ["Frame (0)", "fb", true],
  ]) {
    const ref = first[name];
    const found = await count(ref);
    let clicked = false;
    if (found === 1) {
      await page.locator(`aria-ref=${ref}`).click({ timeout: 5000 });
      const clicks = inFrame
        ? await frame().evaluate((i) => document.getElementById(i).getAttribute("data-clicks"), id)
        : await page.evaluate(
            (i) =>
              (document.getElementById(i) ?? document.getElementById("host").shadowRoot.getElementById(i)).getAttribute(
                "data-clicks",
              ),
            id,
          );
      clicked = clicks === "1";
    }
    out.finds[name] = { ref, found, clicked };
  }

  // A role change gives a new ref, in both modes.
  const before = refs(await page.ariaSnapshot({ mode: "ai" })).Follow;
  await page.evaluate(() => document.getElementById("toggle").setAttribute("role", "link"));
  const after = refs(await page.ariaSnapshot({ mode: "ai" })).Follow;
  out.roleChange = { before, after, oldCount: await count(before), oldResolves: await resolves(before) };

  // What the changes after each rename weigh, as SnapshotTracker sends them.
  const tracker = new SnapshotTracker();
  tracker.next(url, await page.ariaSnapshot({ mode: "ai" }));
  for (let round = 11; round <= 15; round++) {
    await page.evaluate((r) => {
      document.getElementById("cart").textContent = `Cart (${r})`;
    }, round);
    const view = tracker.next(url, await page.ariaSnapshot({ mode: "ai" }));
    out.sizes.push({ kind: view.kind, chars: view.kind === "changes" ? view.text.length : view.snapshot.length });
  }

  // adoptNode() into a frame of the same site, with no snapshot in between.
  const whole = await page.ariaSnapshot({ mode: "ai" });
  for (const ref of allRefs(whole)) firstDocument.add(ref);
  const mover = refs(whole)["Move me"];
  await page.evaluate(() => {
    const doc = document.getElementById("same").contentDocument;
    doc.body.appendChild(doc.adoptNode(document.getElementById("mover")));
  });
  out.adopted = { ref: mover, count: await count(mover), resolves: await resolves(mover) };

  // A navigation of the page: refs of the first document never reach an element of the second.
  const earlier = [...firstDocument];
  const stillFound = async (list) => {
    let n = 0;
    // A ref of a frame that is gone fails with "Invalid frame in aria-ref selector": not found.
    for (const ref of list) if ((await count(ref).catch(() => 0)) > 0) n++;
    return n;
  };
  await page.goto(`${url}b`);
  await page.locator("#part").ariaSnapshot({ mode: "ai" });
  const afterPartial = await stillFound(earlier);
  const second = await page.ariaSnapshot({ mode: "ai" });
  const secondRefs = allRefs(second);
  out.navigation = {
    earlier: earlier.length,
    afterPartial,
    shared: secondRefs.filter((r) => firstDocument.has(r)).length,
    afterFull: await stillFound(earlier),
  };

  // A reload: a new document in the same frame.
  await page.reload();
  const third = await page.ariaSnapshot({ mode: "ai" });
  const seenBefore = new Set([...earlier, ...secondRefs]);
  out.reload = {
    shared: allRefs(third).filter((r) => seenBefore.has(r)).length,
    afterFull: await stillFound(secondRefs),
  };

  // A navigation of a child frame: the same frame, a new document.
  while (!frame()) await new Promise((r) => setTimeout(r, 50));
  const child = frame();
  await child.waitForSelector("#fb");
  const fourth = await page.ariaSnapshot({ mode: "ai" });
  const framePrefix = prefixOf(refs(fourth)["Frame (0)"]);
  const inFrame = allRefs(fourth, framePrefix);
  await child.goto(`http://localhost:${port}/frame2`);
  const fifth = await page.ariaSnapshot({ mode: "ai" });
  const nextPrefix = prefixOf(refs(fifth).N1);
  const next = allRefs(fifth, nextPrefix);
  out.frameNavigation = {
    samePrefix: framePrefix === nextPrefix,
    before: inFrame.length,
    after: next.length,
    shared: next.filter((r) => inFrame.includes(r)).length,
    afterFull: await stillFound(inFrame),
  };

  // Snapshots that overlap while the frame navigates: three at a time, started a few
  // milliseconds apart around each navigation. Every ref must name one button of one document.
  const named = new Map();
  const overlap = { rounds: 30, snapshots: 0, failed: 0, conflicts: 0, spanned: 0, refs: 0, earlierFound: 0 };
  const earlierRefs = [];
  for (let k = 1; k <= overlap.rounds; k++) {
    const startedIn = k - 1;
    const going = child.goto(`http://localhost:${port}/d${k}`).catch(() => {});
    const reads = [0, 3, 9].map(async (wait) => {
      await new Promise((r) => setTimeout(r, wait));
      try {
        return await page.ariaSnapshot({ mode: "ai" });
      } catch {
        overlap.failed++;
        return "";
      }
    });
    const snapshots = await Promise.all(reads);
    await going;
    for (const snapshot of snapshots) {
      overlap.snapshots++;
      const seen = new Set();
      for (const m of snapshot.matchAll(/"(D(\d+)-b\d)" \[ref=((?:f\d+)?e\d+)\]/g)) {
        const [, name, step, ref] = m;
        seen.add(Number(step));
        if (named.has(ref) && named.get(ref) !== name) overlap.conflicts++;
        named.set(ref, name);
      }
      if (seen.has(k) && startedIn > 0) overlap.spanned++;
    }
    for (const [ref, name] of named) if (!name.startsWith(`D${k}-`)) earlierRefs.push(ref);
  }
  overlap.refs = named.size;
  // Refs of earlier documents, after the last snapshot: none finds a button now.
  for (const ref of [...new Set(earlierRefs)]) if ((await count(ref).catch(() => 0)) > 0) overlap.earlierFound++;
  out.overlap = overlap;
} finally {
  await browser.close();
  server.close();
}
process.stdout.write(JSON.stringify(out));
