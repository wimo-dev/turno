---
"turno-browser": minor
---

`turno-browser-mcp --engine lightpanda --isolated` now starts. Read mode without an identity already keeps nothing between sessions (a fresh Lightpanda with no cookie jar each time), so `--isolated` asks for what it does and is accepted, instead of failing with "cannot be combined with --isolated". `--identity` with `--isolated` is still refused, and now says why.
