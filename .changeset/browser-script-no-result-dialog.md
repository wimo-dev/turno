---
"turno-browser": patch
---

When a script returns `undefined` or `null` and a dialog is the only reason its storage read was interrupted, `browser_evaluate`, `browser_evaluate_page` and `browser_run_code_unsafe` show that value along with any dialog reported in the result. When the script's result is withheld, the response tells you to answer or dismiss the dialog with `browser_handle_dialog` and then read the page with a separate call.
