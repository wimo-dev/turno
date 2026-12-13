---
"turno-browser": patch
---

`closeBackgroundTabs` reads again, right before each tab it closes, whether a session holds the browser or a call runs (`"sharing": "session"`), and which sessions are live; before, it read that once, before the tabs' titles. With `"sharing": "session"`, `backgroundTabs` names the lease holder as the session of every tab, where it said none.
