---
"turno-browser": minor
---

`status`, `show` and `background status` (text and `--json`) now report what each running server of an identity is doing and what it costs: the engine and browser pid, when the browser launched and how long the launch took, the pages open and parked, the last navigation, and the memory of the server's process tree (PSS on Linux, RSS on macOS, not measured on Windows), split into server and browser.
