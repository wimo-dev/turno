---
"turno-browser": patch
---

A tool call with a file argument (browser_take_screenshot, browser_snapshot or browser_file_upload with a file) no longer fails on every identity when another identity's identity.json is from a newer turno-browser; that identity's extension folders stay out of reach.
