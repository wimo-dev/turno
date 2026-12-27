#!/usr/bin/env node
import { enableCompileCache } from "../compile-cache.js";

// The cache first, so the server and everything it imports load from it (mcp-server.ts is the
// program; a static import would load it before this line runs).
enableCompileCache();
// Then the driver patches that are on, before anything loads patchright-core. Their flags are taken
// out of the arguments here, so the server's parser never sees them.
const { enabledDriverPatches, installDriverHook, takeDriverArgs } = await import("../driver-patches/hook.js");
const taken = takeDriverArgs(process.argv.slice(2), process.env);
if (taken.problems.length > 0) {
  for (const problem of taken.problems) process.stderr.write(`turno-browser-mcp: ${problem}\n`);
  process.exit(2);
}
process.argv.splice(2, process.argv.length - 2, ...taken.rest);
installDriverHook(enabledDriverPatches(process.env));
await import("./mcp-server.js");
