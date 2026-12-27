---
"turno-browser": patch
"turno-cli": patch
---

turno-browser and turno-browser-mcp keep Node's compile cache in the user cache dir ($XDG_CACHE_HOME/turno, as turno does), so a later start skips compiling the modules it loads. NODE_DISABLE_COMPILE_CACHE turns it off.

With NODE_COMPILE_CACHE set, turno and turno-browser leave the cache to Node, which no longer falls back to the shared temp dir when that folder cannot be used.
