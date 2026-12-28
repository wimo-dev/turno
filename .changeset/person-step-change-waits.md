---
"turno-browser": minor
"turno-cli": patch
---

turno-browser-mcp takes `--change-waits on` (or `TURNO_BROWSER_CHANGE_WAITS=on`). It is off by default. With it on, a person step (`browser_request_human`, or a page's passkey prompt) waits for a change the page reports instead of reading the page every 150 ms: a click, a changed field or Done in the page, a navigation or a URL change, the end of the pause or of the call, and with `until.selector`, a change to the page's DOM or its open shadow roots. It still reads the page once a second, and for a step with `until.selector` every 150 ms on a page with open shadow roots; a change no observer reports, such as a style that shows an element without changing the DOM, is seen at that read. A reported change that lands while the step reads the page wakes the next wait at once. When a server has it on, `turno browser doctor` and `turno browser show <id>` say so.
