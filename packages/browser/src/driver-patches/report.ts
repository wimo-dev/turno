import { readFileSync } from "node:fs";
import { applyDriverPatches, type DriverPatch, type PatchOutcome } from "./format.js";
import { driverFilePaths, enabledDriverPatches, takeDriverArgs } from "./hook.js";
import { DRIVER_PATCHES } from "./index.js";

/**
 * Which driver patches are on where, and whether each applies to the installed driver, for the
 * programs' start line, doctor and show. Nothing here loads the driver: it reads the file the hook
 * would edit.
 */

/** The patches a turno-browser-mcp server turns on, from its arguments, then its environment. */
export function serverDriverPatches(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  patches: readonly DriverPatch[] = DRIVER_PATCHES,
): DriverPatch[] {
  const copy: NodeJS.ProcessEnv = { ...env };
  takeDriverArgs(args, copy, patches);
  return enabledDriverPatches(copy, patches);
}

/** What applying these patches together to the installed driver file gives, without loading it. */
export function driverPatchOutcomes(
  patches: readonly DriverPatch[],
  read: () => string = () => readFileSync(driverFilePaths().real, "utf8"),
): PatchOutcome[] {
  if (!patches.length) return [];
  let source: string;
  try {
    source = read();
  } catch {
    return patches.map((p) => ({ id: p.id, applied: false, why: "error" }));
  }
  return applyDriverPatches(source, patches).outcomes;
}

/** Why a patch did not apply, for a person. */
export function unavailableReason(why: Exclude<PatchOutcome, { applied: true }>["why"]): string {
  switch (why) {
    case "version":
      return "the installed patchright-core is not the version it is written for";
    case "anchor":
      return "the code it edits is not in the driver file exactly once";
    case "overlap":
      return "one of its edits overlaps another edit";
    case "license":
      return "an edit would touch a license notice";
    case "format":
      return "the patch is not well formed";
    case "late":
      return "the driver had loaded before the hook";
    case "error":
      return "the driver file could not be read or edited";
  }
}

/**
 * A program's start with driver patches on: one line naming those that apply, and one line for
 * each that does not, with the reason. Returns the patches that apply, the ones to hook.
 */
export function driverPatchesAtStart(
  patches: readonly DriverPatch[],
  program: string,
  write: (line: string) => void = (line) => process.stderr.write(line),
  read?: () => string,
): DriverPatch[] {
  if (!patches.length) return [];
  const outcomes = driverPatchOutcomes(patches, read);
  // By position, as the outcomes come: a second patch with the same id is refused on its own.
  const applied = patches.filter((_, i) => outcomes[i]?.applied === true);
  if (applied.length) write(`${program}: driver patches on: ${applied.map((p) => p.id).join(", ")}\n`);
  for (const o of outcomes)
    if (!o.applied) write(`${program}: driver patch ${o.id} is off: ${unavailableReason(o.why)}\n`);
  return applied;
}
