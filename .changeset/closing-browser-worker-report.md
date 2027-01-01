---
"turno-browser": patch
---

A browser that closes while one of Chrome's own extension workers is starting no longer ends the server or turns the session's next tool result into an "Assertion error": the server drops that one rejection from patchright with a line on stderr, and handles every other rejection as before.
