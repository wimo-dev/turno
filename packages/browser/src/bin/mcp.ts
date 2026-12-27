#!/usr/bin/env node
import { enableCompileCache } from "../compile-cache.js";

// The cache first, so the server and everything it imports load from it (mcp-server.ts is the
// program; a static import would load it before this line runs).
enableCompileCache();
// Then the driver patches that are on, before anything loads patchright-core.
const { enabledDriverPatches, installDriverHook } = await import("../driver-patches/hook.js");
installDriverHook(enabledDriverPatches(process.argv.slice(2), process.env));
await import("./mcp-server.js");
