---
"turno-browser": minor
---

`settleAfter` (`turno-browser/page`) takes every timing of the wait after an action as an option: `graceMs`, `requestCapMs`, `navigationCapMs`, `quietCapMs` (the ceiling when the action starts no request) and `quietFrames`. It also takes `ignoreRequests`, which leaves analytics and beacon requests out, and `TELEMETRY_REQUESTS` is a starting list for it. `onReport` hears how each wait ended (`SettleReport`): its time, `settled` or `unsettled` with what was still going (requests, a navigation's load, or the DOM), and the requests it counted and left out. The MCP server adds the same report to a JSON result as `turno.wait`. A timing that is negative or not a number is an error. `SettleRequest` now includes `url()`, which Playwright and patchright requests have.
