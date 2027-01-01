---
"turno-browser": patch
---

With `--cbor-pipe on`, the macOS check reads the app's Info.plist (XML or binary) with a plist reader and names the app only by its root dictionary's keys; a plist it cannot read keeps JSON.
