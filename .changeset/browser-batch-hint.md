---
"turno-browser": minor
---

`browser_batch` says it is for pages too: its description now says that a `browser_find` or `browser_evaluate` action returns its result on its line, so `[browser_navigate, browser_find]` for each page reads them all in one call. An agent that opens pages one call at a time gets that hint once per session, in the result of its third `browser_navigate` since its last batch (`turno.hint` in JSON). The benchmark suite gains a `count` task (count the Pending rows of a 120-row table).
