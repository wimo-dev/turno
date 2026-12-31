---
"turno-browser": patch
---

With `--cbor-pipe on`, the macOS check reads the app's Info.plist with a plist reader, XML or binary, and names the app only by its root dictionary's own keys. A key inside a CDATA section or a nested dictionary no longer counts, and an identifier written as CDATA or with whitespace inside its tags is read, so such an app is not taken for Chrome or Chromium. CFBundleName names the app only when the root has no CFBundleIdentifier, and a plist it cannot read keeps JSON, saying why.
