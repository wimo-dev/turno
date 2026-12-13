---
"turno-browser": patch
---

`do <id> emulate --cpu <rate>` runs the session's tab that many times slower, with Chrome's `Emulation.setCPUThrottlingRate` (`--cpu default` ends it). It lasts for the session like the media features: `do <id> session` shows it, and `end`, `tabs new` and `tabs select` set the tab's rate to the session's. A tool call asks for it with `_meta.cpuRate` on `browser_emulate_media`. It needs Chrome; another engine gets an error naming it.
