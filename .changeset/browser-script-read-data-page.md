---
"turno-browser": patch
---

The read after `browser_evaluate` and `browser_evaluate_page` no longer reads a page of the script's group whose URL is `data:`: such a document has no origin of its own, so no web storage of the script's, and a `data:` tab that is slow or shows a dialog no longer holds the script's result.
