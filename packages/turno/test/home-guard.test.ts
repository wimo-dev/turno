import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardFindings } from "./helpers/global-setup.js";

/**
 * The turno CLI's run gets the same guard HOME as the browser's: anything written there by a
 * test or by the code under test fails the run, so the real home is never reached. These cases
 * fail if the guard stops reporting what a run could leave behind.
 */

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "guard-home-test-"));
  home = join(root, "home");
  mkdirSync(home);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("guardFindings, the guard the whole run's HOME leans on", () => {
  it("reports nothing for a home the setup alone made", () => {
    expect(guardFindings(home)).toEqual([]);
  });

  it("reports a file a test left at the top of the home", () => {
    writeFileSync(join(home, "stray.txt"), "x");
    expect(guardFindings(home)).toContain("stray.txt");
  });

  it("reports an identity written the way the real folder holds one", () => {
    mkdirSync(join(home, ".local", "share", "turno", "browser", "identities", "slide"), { recursive: true });
    writeFileSync(join(home, ".local", "share", "turno", "browser", "identities", "slide.json"), "{}");
    expect(guardFindings(home)).toContain(join(".local", "share", "turno", "browser", "identities", "slide.json"));
  });

  it("reports what the CLI leaves in its state folders", () => {
    mkdirSync(join(home, ".local", "state", "turno"), { recursive: true });
    writeFileSync(join(home, ".local", "state", "turno", "reputation.jsonl"), "{}");
    expect(guardFindings(home)).toContain(join(".local", "state", "turno", "reputation.jsonl"));
  });

  it("reports the same entry once, sorted, whatever order it was written in", () => {
    writeFileSync(join(home, "b.txt"), "x");
    writeFileSync(join(home, "a.txt"), "x");
    const found = guardFindings(home);
    expect(found).toEqual([...new Set(found)].sort());
    expect(found).toContain("a.txt");
    expect(found).toContain("b.txt");
  });
});
