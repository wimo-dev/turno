---
"turno-browser": patch
---

Clean up launched Chrome processes when their owner exits and limit core dumps on supported platforms. Off by default. Enable with `--orphan-guard on` or `TURNO_BROWSER_ORPHAN_GUARD=on`.
