import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardFindings } from "./helpers/global-setup.js";

/**
 * The guard HOME of the whole run is only a guard while `guardFindings` still reports what lands
 * there: it is what failed the shard that wrote an identity and a Chrome profile into a run's
 * home, and what keeps a test from reaching the real one. These cases fail if it stops reporting.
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
    // The shape that reached the real home: identities/<id>.json and its folder.
    mkdirSync(join(home, ".local", "share", "turno", "browser", "identities", "slide"), { recursive: true });
    writeFileSync(join(home, ".local", "share", "turno", "browser", "identities", "slide.json"), "{}");
    const found = guardFindings(home);
    expect(found).toContain(join(".local", "share", "turno", "browser", "identities", "slide.json"));
    expect(found.some((p) => p.endsWith("identities/slide") || p.endsWith("identities\\slide"))).toBe(true);
  });

  it("reports what a browser leaves under the home", () => {
    mkdirSync(join(home, ".config", "google-chrome", "Crash Reports"), { recursive: true });
    expect(guardFindings(home).some((p) => p.includes(join(".config", "google-chrome")))).toBe(true);
  });

  it("keeps the folders the setup makes and Windows' own, so a clean run is not failed", () => {
    // The setup mounts the Windows profile folders; on every OS the same names are allowed.
    for (const dir of [join(home, "AppData"), join(home, "AppData", "Local"), join(home, "AppData", "Roaming")])
      mkdirSync(dir, { recursive: true });
    mkdirSync(join(home, "AppData", "Local", "ms-playwright", "b"), { recursive: true });
    expect(guardFindings(home)).toEqual([]);
    // What Playwright keeps under its own folder is allowed; a turno folder beside it is not.
    mkdirSync(join(home, "AppData", "Local", "ms-playwright", "b", "browser@123"), { recursive: true });
    expect(guardFindings(home)).toEqual([]);
    mkdirSync(join(home, ".local", "share", "turno"), { recursive: true });
    expect(guardFindings(home).some((p) => p.includes(join(".local", "share", "turno")))).toBe(true);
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
