---
"turno-browser": patch
---

`turno-browser tabs <id>` lists the tabs of the identity's background server: number, address, title, the session that holds each one or last worked in it (with that session's process, or "ended"), and how long since a session took it. `turno-browser sessions <id>` lists its sessions: process, idle time or calls under way, and tabs. Both read without opening a session or starting Chrome, take `--json`, and say so when no background server runs. An agent's own server is not listed.
