---
"turno-browser": patch
---

`turno-browser tabs <id> --close-blank` closes the background server's tabs that show `about:blank` (parked tabs keep their address and stay), and `--close-ended` the tabs of sessions that ended (`"sharing": "tabs"`). Neither closes a tab a session holds or works in now, nor a blank tab no session has used while a call runs; with `"sharing": "session"` nothing closes while a session holds the browser or a call runs, and the command says why. Neither opens a session or starts Chrome. The closed tabs print first, then what stays open; a tab that would not close makes the command exit 1. With `--json`, each tab has `closed`, and a closed tab has no `index`.
