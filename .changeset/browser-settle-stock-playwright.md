---
"turno-browser": patch
---

`settleAfter` in `turno-browser/page` now checks the DOM of a stock Playwright page in the page's own world, and leaves nothing behind there. Before, it asked for patchright's isolated world with a fourth argument that Playwright's `evaluate` refuses, so the check failed on every look and the wait ran to its ceiling.
