import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyDriverPatches,
  DRIVER_FILE,
  type DriverPatch,
  marker,
  patchProblems,
  sha256,
} from "../src/driver-patches/format.js";
import { DRIVER_PATCHES } from "../src/driver-patches/index.js";
import { DRIVER_PATCH_SETTINGS } from "../src/driver-patches/settings.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
  dependencies: Record<string, string>;
};
const requireFromPackage = createRequire(join(here, "..", "package.json"));

function pinnedFile(): { path: string; version: string } {
  const path = realpathSync(
    requireFromPackage.resolve(`${DRIVER_FILE.package}/${DRIVER_FILE.path.replace(/\.js$/, "")}`),
  );
  const version = (requireFromPackage(`${DRIVER_FILE.package}/package.json`) as { version: string }).version;
  return { path, version };
}

describe("the patches' settings", () => {
  it("are listed for argv.ts, in the same order, so a registration's flags drop them", () => {
    expect(DRIVER_PATCHES.map((p) => p.setting)).toEqual(DRIVER_PATCH_SETTINGS);
  });
});

describe("the pinned driver file", () => {
  it("is the version turno-browser depends on, with the recorded hash", () => {
    const { path, version } = pinnedFile();
    expect(pkg.dependencies[DRIVER_FILE.package]).toBe(DRIVER_FILE.version);
    expect(version).toBe(DRIVER_FILE.version);
    expect(sha256(readFileSync(path, "utf8"))).toBe(DRIVER_FILE.sha256);
  });

  it("takes every registered patch: well formed, each anchor exactly once, all of them together", () => {
    const source = readFileSync(pinnedFile().path, "utf8");
    const ids = new Set<string>();
    for (const patch of DRIVER_PATCHES) {
      expect(patchProblems(patch)).toEqual([]);
      expect(ids.has(patch.id)).toBe(false);
      ids.add(patch.id);
      expect(applyDriverPatches(source, [patch]).outcomes).toEqual([{ id: patch.id, applied: true }]);
    }
    const all = applyDriverPatches(source, DRIVER_PATCHES);
    expect(all.outcomes.every((o) => o.applied)).toBe(true);
    for (const patch of DRIVER_PATCHES) expect(all.source.includes(marker(patch.id))).toBe(true);
  });
});

// A made-up source, so these checks do not depend on the real file.
const SOURCE = [
  "/* Copyright (c) Example. Licensed under the Apache License 2.0. */",
  'chromeArguments.push("--remote-debugging-pipe");',
  "function frame(message) { return JSON.stringify(message) + '\\0'; }",
  "function other() { return 'kept as it is'; }",
].join("\n");
const PIN = sha256(SOURCE);

const patch = (id: string, edits: Array<[string, string]>): DriverPatch => ({
  id,
  setting: `--${id}`,
  reason: "Says why.",
  edits: edits.map(([anchor, replacement]) => ({ anchor, replacement })),
});

const PIPE = 'chromeArguments.push("--remote-debugging-pipe");';
const FRAME = "function frame(message) { return JSON.stringify(message) + '\\0'; }";

describe("applying driver patches", () => {
  it("applies a patch whose anchors each occur once, and leaves the rest of the file as it is", () => {
    const p = patch("cbor-pipe", [
      [PIPE, `${marker("cbor-pipe")} chromeArguments.push("--remote-debugging-pipe=cbor");`],
      [FRAME, `${marker("cbor-pipe")} function frame(message) { return encode(message); }`],
    ]);
    const out = applyDriverPatches(SOURCE, [p], PIN);
    expect(out.outcomes).toEqual([{ id: "cbor-pipe", applied: true }]);
    expect(out.source).toContain("--remote-debugging-pipe=cbor");
    expect(out.source).toContain("encode(message)");
    expect(out.source.split("\n")[0]).toBe(SOURCE.split("\n")[0]);
    expect(out.source.split("\n")[3]).toBe(SOURCE.split("\n")[3]);
  });

  it("edits nothing when the file's hash is not the pinned one", () => {
    const p = patch("cbor-pipe", [[PIPE, `${marker("cbor-pipe")} x`]]);
    const out = applyDriverPatches(`${SOURCE}\n`, [p], PIN);
    expect(out.source).toBe(`${SOURCE}\n`);
    expect(out.outcomes).toEqual([{ id: "cbor-pipe", applied: false, why: "version" }]);
  });

  it("applies none of a patch's edits when one anchor is missing or occurs twice", () => {
    const missing = patch("cbor-pipe", [
      [PIPE, `${marker("cbor-pipe")} a`],
      ["function absent(message) { return 1; }", `${marker("cbor-pipe")} b`],
    ]);
    expect(applyDriverPatches(SOURCE, [missing], PIN)).toEqual({
      source: SOURCE,
      outcomes: [{ id: "cbor-pipe", applied: false, why: "anchor" }],
    });
    const twice = `${SOURCE}\n${PIPE}`;
    const p = patch("cbor-pipe", [[PIPE, `${marker("cbor-pipe")} a`]]);
    expect(applyDriverPatches(twice, [p], sha256(twice)).outcomes).toEqual([
      { id: "cbor-pipe", applied: false, why: "anchor" },
    ]);
  });

  it("refuses a patch whose shape is wrong: no marker, short anchor, bad id or setting, no reason", () => {
    const noMarker = patch("cbor-pipe", [[PIPE, "chromeArguments.push(1);"]]);
    expect(applyDriverPatches(SOURCE, [noMarker], PIN).outcomes[0]).toEqual({
      id: "cbor-pipe",
      applied: false,
      why: "format",
    });
    expect(patchProblems(noMarker)).toEqual([`cbor-pipe: edit 1 does not carry ${marker("cbor-pipe")}`]);
    expect(patchProblems(patch("x", [["short", `${marker("x")}`]]))).toContain(
      "x: edit 1 has an anchor under 24 characters",
    );
    expect(patchProblems({ ...patch("Bad_Id", []), setting: "nearest", reason: " " })).toEqual([
      "Bad_Id: the id must be lowercase words joined by dashes",
      "Bad_Id: the setting must be a server flag such as --name",
      "Bad_Id: a patch says why the driver needs it",
      "Bad_Id: a patch has at least one edit",
    ]);
  });

  it("keeps the first of two patches whose anchors overlap, and refuses the second", () => {
    const a = patch("first-one", [[PIPE, `${marker("first-one")} a`]]);
    const b = patch("second-one", [['push("--remote-debugging-pipe");', `${marker("second-one")} b`]]);
    const out = applyDriverPatches(SOURCE, [a, b], PIN);
    expect(out.outcomes).toEqual([
      { id: "first-one", applied: true },
      { id: "second-one", applied: false, why: "overlap" },
    ]);
    expect(out.source).toContain(marker("first-one"));
    expect(out.source).not.toContain(marker("second-one"));
  });

  it("refuses an edit that would remove a license or copyright notice", () => {
    const first = SOURCE.split("\n")[0]!;
    const p = patch("cbor-pipe", [[first, `${marker("cbor-pipe")}`]]);
    expect(applyDriverPatches(SOURCE, [p], PIN).outcomes).toEqual([
      { id: "cbor-pipe", applied: false, why: "license" },
    ]);
  });

  it("refuses an edit inside a license comment even when it leaves the word in place", () => {
    const source = `/* Copyright ${"a".repeat(24)} */\nconst x = 1; // ${"b".repeat(24)}\n`;
    const p = patch("cut-notice", [["a".repeat(24), `${marker("cut-notice")}`]]);
    expect(applyDriverPatches(source, [p], sha256(source)).outcomes).toEqual([
      { id: "cut-notice", applied: false, why: "license" },
    ]);
    const outside = patch("outside", [["b".repeat(24), `${marker("outside")}`]]);
    expect(applyDriverPatches(source, [outside], sha256(source)).outcomes).toEqual([{ id: "outside", applied: true }]);
  });

  it("refuses a second patch with the id or the setting of an earlier one", () => {
    const source = `${"a".repeat(24)}\n${"b".repeat(24)}\n${"c".repeat(24)}`;
    const first = patch("same-id", [["a".repeat(24), `${marker("same-id")} 1`]]);
    const again = patch("same-id", [["b".repeat(24), `${marker("same-id")} 2`]]);
    const sameSetting = { ...patch("other-id", [["c".repeat(24), `${marker("other-id")} 3`]]), setting: "--same-id" };
    const out = applyDriverPatches(source, [first, again, sameSetting], sha256(source));
    expect(out.outcomes).toEqual([
      { id: "same-id", applied: true },
      { id: "same-id", applied: false, why: "format" },
      { id: "other-id", applied: false, why: "format" },
    ]);
    expect(out.source).toBe(`${marker("same-id")} 1\n${"b".repeat(24)}\n${"c".repeat(24)}`);
  });
});
