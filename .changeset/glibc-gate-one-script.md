---
"turno-browser": patch
---

The captcha addon's glibc floor is read by one script, `scripts/glibc-floor.mjs`, from both the release's native job and CI's, so the two cannot drift on the ceiling or on how a failed read is treated. The floor is printed to the step summary and to the log.
