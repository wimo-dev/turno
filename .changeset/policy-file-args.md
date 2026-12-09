---
"turno-browser": patch
---

The policy's check of a tool's file argument resolves a relative file name against the same folder the tool writes to, compares paths without case where the file system does, and follows a link whose target does not exist yet.
