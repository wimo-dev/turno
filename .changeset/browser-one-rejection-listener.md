---
"turno-browser": patch
---

A server that serves many sessions at once (`"sharing": "tabs"`, the background server) keeps one `unhandledRejection` listener on the process instead of one per session, so Node no longer prints a MaxListenersExceededWarning past ten sessions. Each session's next result still reports an unhandled rejection, as before.
