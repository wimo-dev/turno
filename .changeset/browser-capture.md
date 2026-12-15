---
"turno-browser": minor
---

New tool `browser_capture`: a read-only record of the session's own traffic, the fetch, XHR and document requests of its tabs, kept across navigations, back and new tabs. `start` begins it, `list` shows method, URL and status with credentials masked as the network tools mask them, and `stop` ends it and drops what it kept. It stays in the server's memory only and ends with the session. With several sessions in one browser it records only the tabs the session holds or last worked in. Frames are left out for now, and it runs on the chrome engine without attach mode or a policy, for now.
