---
"turno-core": patch
"turno-browser": patch
"turno-cli": patch
---

turno-browser-mcp names commands the way turno types them (`turno browser live <id>`, `turno identity set browser:<id>`) when `TURNO_BROWSER_NAMES` is exactly `turno`. turno's names now live in turno-core, shared by turno's host and the server.
