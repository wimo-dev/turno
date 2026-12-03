---
"turno-browser": patch
---

Attach mode: when the agent's tab closes during a step of `browser_batch` or of another of turno's tools (`browser_replay`, `browser_act`) and Chrome moves to one of your tabs that the agent has not selected, the tool's result now says so, as a single tool call's result already did. The batch result shows it under Note. The engines docs now say that `show`, `status` and `doctor` read `identity.json`, so they do not reflect a server started with the `--attach` flag alone.
