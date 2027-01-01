---
"turno-browser": patch
---

When patchright fails to report a service worker (an "Assertion error" raised with no call of turno's on the stack, as when a browser closes while one of Chrome's own extension workers is starting), the server no longer ends or turns the session's next tool result into that error: it drops that one rejection with a line on stderr, and gives every other rejection to Node's own handling as before.
