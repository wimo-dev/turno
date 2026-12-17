---
"turno-browser": patch
---

On Windows, the command lines `setup`, `init` and the extension warnings print are quoted for PowerShell (single quotes, a single quote inside doubled) and say to run them in PowerShell; cmd.exe does not read them. On every platform, `init`'s "To replace it:" line now reads "To replace it, run:".
