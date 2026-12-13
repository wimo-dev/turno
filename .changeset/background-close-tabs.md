---
"turno-browser": patch
---

`closeBackgroundTabs` closes a background server's tabs that show `about:blank` (parked tabs keep their address and stay), or the tabs of sessions that ended (`"sharing": "tabs"`), without opening a session or starting Chrome. It never closes a tab a session holds or works in, nor, while a call runs, a blank tab no session has used yet; with `"sharing": "session"` it closes nothing while a session holds the browser or a call runs, and says why.
