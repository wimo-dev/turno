---
"turno-browser": patch
---

When a dialog is the only reason the storage read after a script was interrupted, `browser_evaluate`, `browser_evaluate_page` and `browser_run_code_unsafe` show an empty result (`undefined` or `null`) along with any dialog reported in the result. When the script's result is withheld, the response tells you to answer or dismiss the dialog with `browser_handle_dialog` and then read the page with a separate call.
