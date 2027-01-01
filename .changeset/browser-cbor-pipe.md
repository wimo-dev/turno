---
"turno-browser": minor
"turno-cli": patch
---

turno-browser-mcp takes `--cbor-pipe on` (or `TURNO_BROWSER_CBOR_PIPE=on`), off by default, to speak to Chrome, Chrome for Testing and Chromium from the first major it was checked with over the launch pipe in Chrome's own CBOR form instead of JSON, where any other browser, an older Chrome or a browser whose name and version cannot be read (on macOS, from its Info.plist) keeps JSON with one line saying why, attach mode keeps JSON, and a browser that does not answer in CBOR stops the launch with a line naming the setting.
