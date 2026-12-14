---
"turno-browser": patch
---

The result that `browser_evaluate`, `browser_evaluate_page` and `browser_run_code_unsafe` return as text is shown once the page's web storage has been read after the script. When that read does not finish (the page shows a dialog, or does not answer within 750 ms), the call says the script ran and that its result is not shown, keeps the dialog the page shows, and the script can run again once the page answers. `browser_evaluate_page` reads the page it ran on, the tab its session is pinned to when it is. Before, the result was shown without that read.
