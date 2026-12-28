---
"turno-browser": minor
---

turno-browser-mcp takes --block-private on (or TURNO_BROWSER_BLOCK_PRIVATE=on), off by default: Chrome's web requests go through a local check that refuses private, loopback, link-local and other restricted addresses after the name resolves. --allow-local <host:port> allows one loopback destination.
