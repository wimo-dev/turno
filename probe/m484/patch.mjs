// Throwaway probe: instruments the settle check and repeats the own-change tests in a checkout.
// usage: node patch.mjs <checkout>
// Each check of the wait pushes what it saw to `__p484` in its world: its mode, whether #t's text
// was in the marks it read (`ownRead`) and wrote, every mutation record it got (first 80) with the
// part's sample count and mark, and every tick with its time, count of changes and calm count.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const edit = (path, pairs) => {
  const file = join(dir, path);
  let s = readFileSync(file, "utf8");
  for (const [old, add, where, optional] of pairs) {
    const n = s.split(old).length - 1;
    if (n !== 1) {
      if (optional && n === 0) continue;
      throw new Error(`${path}: ${n} matches for ${JSON.stringify(old.slice(0, 80))}`);
    }
    s = s.replace(old, where === "before" ? add + old : where === "replace" ? add : old + add);
  }
  writeFileSync(file, s);
};

edit("packages/browser/src/action-wait.ts", [
  [
    "    const firstTick = ticks.n + 1;\n",
    `    const P: any = {
      id,
      mode,
      trusted: sample?.trusted,
      t0: performance.now(),
      rec: [] as unknown[],
      counts: {} as Record<string, number>,
      ticks: [] as unknown[],
      end: null,
    };
    {
      const t = document.getElementById("t");
      P.ownT = t ? { read: !!ownRead?.get(t)?.has("c"), write: !!ownWrite?.get(t)?.has("c") } : null;
      const fs = (globalThis as any).__turnoSample;
      P.found = fs ? { id: fs.id, sid: sample?.id, input: fs.input, frames: fs.frames, parts: !!fs.parts } : null;
      const g = globalThis as any;
      (g.__p484 ??= []).push(P);
    }
`,
  ],
  [
    "    const observer = new MutationObserver((records) => {\n",
    `      for (const r of records) {
        const node = r.type === "characterData" ? r.target.parentNode : r.target;
        const part = r.type === "attributes" ? \`a:\${r.attributeName}\` : "c";
        const n = node ? (parts?.get(node)?.get(part)?.n ?? -1) : -2;
        const own = node ? +!!ownRead?.get(node)?.has(part) : -1;
        const name = (node as Element | null)?.id || node?.nodeName;
        const key = \`\${mode}|\${name}|\${part}|n\${Math.min(n, 3)}|own\${own}\`;
        P.counts[key] = (P.counts[key] ?? 0) + 1;
        if (P.rec.length < 80) P.rec.push([Math.round(performance.now() - P.t0), mode, name, part, n, own]);
      }
`,
  ],
  [
    "      } else calm++;\n",
    "      P.ticks.push([Math.round((performance.now() - P.t0) * 10) / 10, record.changes, calm]);\n",
  ],
  ["      resolve(still);\n", "      P.end = [Math.round(performance.now() - P.t0), still];\n", "before"],
]);

const TRACE = `(globalThis as unknown as { __p484?: unknown[] }).__p484 ?? []`;
const summary = `(t: any[]) => t.map((p) => { const k = p.ticks; const gap = k.length > 1 ? (k[k.length - 1][0] - k[k.length - 2][0]).toFixed(1) : "-"; return \`\${p.mode}\${p.ownT ? (p.ownT.read ? "+r" : "-r") : ""}:\${k.length}t:end\${p.end?.[0]}/\${p.end?.[1]}:lastgap\${gap}\`; }).join(" ")`;

const A = "still waits for a part the action changes again after one whose checks counted every change had changed it";
const rounds = "Number(process.env.P484_ROUNDS ?? 10)";
edit("packages/browser/test/page-api.test.ts", [
  [
    `  it("${A}", async () => {\n`,
    `  for (let round = 1; round <= ${rounds}; round++)\n  it(\`${A}, round \${round}\`, async () => {\n`,
    "replace",
  ],
  [
    `      () => performance.timeOrigin + (window as unknown as { startedAt: number }).startedAt,\n    );\n`,
    `    {
      const trace: any[] = await page.mainFrame().evaluate(() => ${TRACE}, undefined, undefined, true);
      const ms = returnedAt - clickedAt;
      const ok = reports[0]?.outcome === "settled" && ms >= 800;
      console.log(\`P484 A \${process.env.P484_SIDE} round \${round} ms=\${ms.toFixed(1)} first=\${first[0]?.outcome}/\${first[0]?.cause} second=\${reports[0]?.outcome} \${ok ? "ok" : "FAIL"} | \${(${summary})(trace)}\`);
      if (!ok || process.env.P484_TRACE_ALL) console.log(\`P484TRACE A \${process.env.P484_SIDE} round \${round} \${JSON.stringify(trace)}\`);
    }
`,
    "after",
  ],
]);
console.log(`patched ${dir}`);
