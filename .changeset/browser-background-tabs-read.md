---
"turno-browser": patch
---

The background server answers `GET /tabs` with its tabs (number, address, title, parked, the session that holds or last worked in each, how long since a session took it) and its sessions (owner process, idle time, calls in flight, the lease), without opening a session or starting Chrome. A read does not count as activity for the idle limit.
