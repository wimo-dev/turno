import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OUTPUT_KEEP, OUTPUT_MIN_AGE_MS, capOutputFiles, capOutputFolders } from "../src/output-cap.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-13T20:00:00.000Z");
const name = (prefix: string, i: number, ext: string) =>
  `${prefix}-2026-12-01T10-00-00-${String(i).padStart(3, "0")}Z.${ext}`;

/** A folder with `files`, each written `ageMs` ago, and a trace folder. */
function folder(files: [string, number][]): string {
  const dir = mkdtempSync(join(tmpdir(), "tb-output-cap-"));
  dirs.push(dir);
  mkdirSync(join(dir, "traces"));
  for (const [f, ageMs] of files) {
    writeFileSync(join(dir, f), "x");
    utimesSync(join(dir, f), (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
  }
  return dir;
}

const DAY = 86_400_000;

describe("the cap on Playwright's output folder", () => {
  it("keeps the most recently written of Playwright's own files, those of the last hour, and every other file", () => {
    const own = ["my-shot.png", "report.pdf", "page-notes.yml"];
    const dir = folder([
      ...own.map((f): [string, number] => [f, DAY * 9]),
      [name("page", 1, "yml"), DAY * 3],
      [name("console", 2, "log"), DAY * 4],
      // Started long ago, still written to: kept by its write time.
      [name("console", 3, "log"), 60_000],
      [name("page", 4, "png"), DAY],
      [name("network", 5, "log"), OUTPUT_MIN_AGE_MS - 60_000],
    ]);
    capOutputFiles(dir, NOW, 1);
    expect(readdirSync(dir).sort()).toEqual(
      [...own, "traces", name("console", 3, "log"), name("network", 5, "log")].sort(),
    );
  });

  it(`keeps ${OUTPUT_KEEP} by default, and checks a folder at most once a minute`, () => {
    const many = Array.from({ length: OUTPUT_KEEP + 5 }, (_, i): [string, number] => [
      name("page", i, "yml"),
      DAY + i * 1000,
    ]);
    const dir = folder(many);
    capOutputFolders([dir], NOW);
    expect(readdirSync(dir)).toHaveLength(OUTPUT_KEEP + 1);
    expect(readdirSync(dir)).toContain(many[OUTPUT_KEEP - 1]![0]);
    expect(readdirSync(dir)).not.toContain(many[OUTPUT_KEEP]![0]);
    for (const i of [1, 2]) writeFileSync(join(dir, name("console", 900 + i, "log")), "x");
    for (const f of readdirSync(dir).filter((f) => f.startsWith("console")))
      utimesSync(join(dir, f), (NOW - DAY) / 1000, (NOW - DAY) / 1000);
    capOutputFolders([dir], NOW + 30_000);
    expect(readdirSync(dir)).toHaveLength(OUTPUT_KEEP + 3);
    capOutputFolders([dir], NOW + 60_000);
    expect(readdirSync(dir)).toHaveLength(OUTPUT_KEEP + 1);
  });
});
