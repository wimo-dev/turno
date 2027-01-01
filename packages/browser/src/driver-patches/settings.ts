/**
 * The server flag of every driver patch (`setting` in index.ts), kept apart so argv.ts can take them
 * out of a registration's arguments without loading the patches. A test checks the two lists match.
 */
export const DRIVER_PATCH_SETTINGS: readonly string[] = ["--role-prefilter", "--orphan-guard", "--cbor-pipe"];
