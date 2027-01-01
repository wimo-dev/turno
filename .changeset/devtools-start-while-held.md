---
"turno-browser": patch
---

`browser_start_tracing`, `browser_start_video` and `browser_start_recording` are refused while `browser_login` or a person step holds the page, until that page has moved on to another document and the step has ended.
