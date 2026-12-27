import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type DriverPatch, marker } from "../src/driver-patches/format.js";
import { driverFilePaths } from "../src/driver-patches/hook.js";
import { driverPatchesAtStart, driverPatchOutcomes } from "../src/driver-patches/report.js";

const ANCHOR = "const version3 = process.env.PW_VERSION_OVERRIDE || packageJSON.version;";
const probe = (id: string, anchor = ANCHOR): DriverPatch => ({
  id,
  setting: `--${id}`,
  reason: "A test.",
  edits: [{ anchor, replacement: `${marker(id)} ${anchor}` }],
});

describe("driver patches at a program's start", () => {
  const start = (patches: DriverPatch[], read?: () => string) => {
    const lines: string[] = [];
    const applied = driverPatchesAtStart(patches, "turno-browser-mcp", (l) => lines.push(l), read);
    return { applied: applied.map((p) => p.id), lines };
  };

  it("says a patch is off, with the reason, when the installed driver has another hash", () => {
    expect(
      start([probe("probe-one"), probe("probe-two", "something else in the file, maybe")], () => "another file"),
    ).toEqual({
      applied: [],
      lines: [
        "turno-browser-mcp: driver patch probe-one is off: the installed patchright-core is not the version it is written for\n",
        "turno-browser-mcp: driver patch probe-two is off: the installed patchright-core is not the version it is written for\n",
      ],
    });
  });

  it("names the patches that apply as on, and only hooks those", () => {
    expect(start([probe("probe-one"), probe("probe-two", "not in the driver file at all, anywhere")])).toEqual({
      applied: ["probe-one"],
      lines: [
        "turno-browser-mcp: driver patches on: probe-one\n",
        "turno-browser-mcp: driver patch probe-two is off: the code it edits is not in the driver file exactly once\n",
      ],
    });
  });

  it("names an edit that overlaps another patch's, and a second patch with the same id, apart", () => {
    expect(start([probe("probe-one"), probe("probe-two")])).toEqual({
      applied: ["probe-one"],
      lines: [
        "turno-browser-mcp: driver patches on: probe-one\n",
        "turno-browser-mcp: driver patch probe-two is off: one of its edits overlaps another edit\n",
      ],
    });
    expect(start([probe("probe-one"), probe("probe-one")])).toEqual({
      applied: ["probe-one"],
      lines: [
        "turno-browser-mcp: driver patches on: probe-one\n",
        "turno-browser-mcp: driver patch probe-one is off: the patch is not well formed\n",
      ],
    });
  });

  it("says nothing and reads nothing with no patch on", () => {
    expect(
      start([], () => {
        throw new Error("read");
      }),
    ).toEqual({ applied: [], lines: [] });
  });

  it("reports an unreadable driver file as an error, not a crash", () => {
    expect(
      driverPatchOutcomes([probe("probe-one")], () => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }),
    ).toEqual([{ id: "probe-one", applied: false, why: "error" }]);
    expect(driverPatchOutcomes([probe("probe-one")], () => readFileSync(driverFilePaths().real, "utf8"))).toEqual([
      { id: "probe-one", applied: true },
    ]);
  });
});
