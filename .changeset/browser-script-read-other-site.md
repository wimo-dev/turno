---
"turno-browser": patch
---

A script whose `browser_evaluate` or `browser_evaluate_page` call opens a page of another site, or sends a page it opened to another site, now has its result withheld, also when the page holds no value; before, the result was shown. The call's message says to open the page with one call and read it with another.
