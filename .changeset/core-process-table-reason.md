---
"turno-core": patch
---

`readProcTableWithReason` reads the process table like `readProcTable` and says why it could not: the command timed out, was not found, or exited with a code, with the first line it wrote to stderr. `readProcTable` returns the same as before.
