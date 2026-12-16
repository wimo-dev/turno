---
"turno-browser": minor
"turno-cli": patch
---

An identity with `--consent full` lists `browser_evaluate_page` without `TURNO_BROWSER_PAGE_SCRIPTS`; a policy that disables `evaluate` still leaves it out, and it stays refused on a page `browser_login` filled.
