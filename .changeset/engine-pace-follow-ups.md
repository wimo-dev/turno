---
"turno-browser": patch
---

`turno-browser/engine`: once the store acknowledges an admission in time, `admit` resolves and records only `admit`, even when its signal aborts or its deadline passes before it returns; before, the slot was spent and the call rejected with `CLOSED` or `TIMEOUT` as well. Each attempt starts from a fresh state.
