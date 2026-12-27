---
"turno-browser": minor
"turno-cli": patch
---

turno-browser-mcp takes `--cbor-pipe on` (or `TURNO_BROWSER_CBOR_PIPE=on`): turno-browser speaks to Chrome over its launch pipe in Chrome's own CBOR form instead of JSON, which Chrome otherwise converts every protocol message to and from. It applies to Google Chrome, Chrome for Testing and Chromium from the first major it was checked with; another browser, an older Chrome or attach mode keeps JSON and prints one line saying why, and a browser that does not answer in CBOR stops the launch with a line naming the setting. A message nested more than 300 levels deep, the most Chrome reads, fails with an error naming its depth instead of being cut short. It is off unless you turn it on.
