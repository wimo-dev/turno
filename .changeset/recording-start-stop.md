---
"turno-browser": patch
---

browser_login and browser_request_human are no longer left refused after a trace or video is stopped while it was starting. A stop sent while its recording start is still running now asks you to retry once the start finishes. This applies to traces, videos and action recordings.
