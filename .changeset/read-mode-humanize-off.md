---
"turno-browser": patch
---

Read mode no longer fails every call when humanize is on. A server started with `--engine lightpanda` for an identity whose `humanize` is set, or with `--humanize` and `--engine lightpanda` together, now reads with humanize off and says so once, in its first result and on stderr: Lightpanda lays out no page, so there is nothing for human-like input to do.
