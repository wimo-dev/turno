import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MARKED_NOTE_HEADINGS, NOTE_HEADINGS } from "../src/notes.js";

/** Sections that are what a tool returned: not notes. */
const RESULTS = [
  "Result",
  "Error",
  "Page",
  "Title",
  "Snapshot",
  "Act",
  "Batch",
  "Budget",
  "Captcha",
  "Capture",
  "CPU",
  "Data",
  "Dialog",
  "Extract",
  "Flow",
  "Flows",
  "Observe",
  "Parameters",
  "Person step",
  "Proposed actions",
  "Remaining steps",
  "Replay",
  "Response body",
  "Request body",
];

describe("NOTE_HEADINGS", () => {
  it("names every note heading in the source: a new heading is a note or a result, never neither", () => {
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const headings = new Set<string>();
    for (const f of files) {
      const text = readFileSync(join(src, f), "utf8");
      for (const m of text.matchAll(/### ([A-Z][A-Za-z' ]*[A-Za-z])/g)) headings.add(m[1]!);
      // withTrailer writes `### ${title}`; its title is typed as a TurnoNote.
      for (const m of text.matchAll(/withTrailer\(\s*[\w.]+,\s*"([^"]+)"/g)) headings.add(m[1]!);
    }
    const known = new Set<string>([...NOTE_HEADINGS, ...MARKED_NOTE_HEADINGS, ...RESULTS]);
    expect([...headings].filter((h) => !known.has(h))).toEqual([]);
    expect([...NOTE_HEADINGS, ...MARKED_NOTE_HEADINGS].filter((h) => !headings.has(h))).toEqual([]);
  });
});
