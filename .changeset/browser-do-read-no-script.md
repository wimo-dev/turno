---
"turno-browser": patch
---

`turno-browser do read` reads the page without running an agent script, so a later `browser_login` on that site still fills.

`browser_read` takes `text: true` to return the visible text of the page, or of the element a ref names, instead of its snapshot.

With the Camoufox engine, `text: true` is not available, and `turno-browser do read` reads with `browser_evaluate` as before.
