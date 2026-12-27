#!/usr/bin/env node
import { enableCompileCache } from "../compile-cache.js";

// The cache first, so the server and everything it imports load from it (mcp-server.ts is the
// program; a static import would load it before this line runs).
enableCompileCache();
await import("./mcp-server.js");
