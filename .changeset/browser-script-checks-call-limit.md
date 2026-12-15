---
"turno-browser": patch
---

A script tool (`browser_evaluate`, `browser_evaluate_page`, `browser_run_code_unsafe`) whose page never finishes loading what the script started (a post-back the server never answers) is answered within the call limit (`TURNO_BROWSER_CALL_TIMEOUT`) counted from the end of the script and the tool's own wait after it, with what is still pending, instead of running on to the 10-minute script limit. The script itself keeps its own limit.
