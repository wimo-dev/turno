---
"turno-cli": patch
---

A usage error from turno-browser (an identity that does not exist, a wrong flag) reaches `turno browser` and `turno identity` as one line with the usage exit code, as it does from turno-browser on its own, instead of a stack trace and exit 1. turno-browser throws the error classes of its own copy of turno-core, so turno also tells `UsageError` and `CliError` apart by name, and takes a `CliError`'s code only when a process can exit with it (an integer from 1 to 255).
