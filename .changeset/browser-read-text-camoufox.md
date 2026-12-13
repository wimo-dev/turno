---
"turno-browser": patch
---

`browser_read` with `text: true` now works with the Camoufox engine. It reads the text with Playwright's `innerText` (an SVG part's `textContent`), which runs in Playwright's utility world, so it is not a script of the agent there either and a getter the page overrides does not change it. Playwright dispatches two DOM events before it reads, so on Camoufox the page can see the read and change its text just before it. `turno-browser do read` no longer reads with `browser_evaluate` on Camoufox, so `browser_login` still fills a page it read. A server from before this change that refuses the text on Camoufox makes `do read` fail and say to restart it.
