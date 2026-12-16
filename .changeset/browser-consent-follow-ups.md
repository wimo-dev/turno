---
"turno-browser": patch
---

`show` and `doctor` list `evaluatePage` and say where it comes from (consent, `TURNO_BROWSER_PAGE_SCRIPTS`, or the policy); the server's help says consent lists `browser_evaluate_page`; `storage-state` says to close the identity's browser first; the policy docs say a site kept before consent was turned on stays refused until `clear-site`.
