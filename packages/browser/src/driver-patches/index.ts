import { CBOR_PIPE } from "./cbor-pipe.js";
import type { DriverPatch } from "./format.js";
import { orphanGuardPatch } from "./orphan-guard.js";
import { ROLE_PREFILTER } from "./role-prefilter.js";

/**
 * Every patch turno-browser can apply to the driver, each from its own file in this folder. A test
 * checks each one against the pinned patchright-core file (test/driver-patches.unit.test.ts).
 */
export const DRIVER_PATCHES: readonly DriverPatch[] = [ROLE_PREFILTER, orphanGuardPatch, CBOR_PIPE];
