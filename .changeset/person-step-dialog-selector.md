---
"turno-browser": patch
---

A person step (`browser_request_human`) with `until.selector` ends when the person resumes, the call is cancelled, the tab closes or the step times out, also when the page shows a dialog right as the step checks the selector. Before, the step stayed open until someone answered the dialog.
