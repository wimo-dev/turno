---
"turno-browser": patch
---

The tabs a session lets go of when it ends go back to the media features the browser was launched with (Chrome's own, or a `--config` file's `contextOptions`): a media type, color scheme, reduced motion, forced colors or contrast it emulated no longer comes with the tab to the next session that takes it. With `"sharing": "tabs"` that is the session's tabs, reset before another session can take them; with `"sharing": "session"` on a background server, every tab, when the session had the browser to itself. A dialog open in a tab does not hold up the end of the session: each tab gets 1 s.
