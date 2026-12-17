---
"turno-browser": patch
---

Extension folders are kept in one spelling: `set --extension /a/` and `/a` are one entry, `--no-extension` removes an entry stored with a trailing separator, and a record kept under one is still found. A drive root (`C:\`) and a share root (`\\server\share\`) keep theirs. `--no-extension` now needs an absolute path, as `--extension` does, and both refuse a Windows server path with no share (`\\server`).
