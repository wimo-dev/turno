---
"turno-browser": patch
---

A click whose result opens a dialog (an `alert` in the answer of a form POST, say) no longer leaves the call without an answer in a Chrome with a window, holding every later call while the dialog stays open: the check for the person's own input reads the page within 750 ms and skips a page that shows a dialog, and the wait after an action stops when one opens. The call now returns with the dialog, and `browser_handle_dialog` answers it. A new call watchdog answers any call still running after 90 seconds (`TURNO_BROWSER_CALL_TIMEOUT`, `"0"` turns it off) with what was pending and what the page shows, and the server keeps serving; a call a dialog catches midway is answered with the dialog a second later. Tools that wait for a person, a model or a condition you named are not limited, and the tools that run a script (`browser_evaluate`, `browser_run_code_unsafe`) have a limit of their own, 10 minutes (`TURNO_BROWSER_SCRIPT_TIMEOUT`).
