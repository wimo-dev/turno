---
"turno-browser": minor
---

`browser_click` takes `follow: true` (`do <id> click <ref> --follow`): the session moves to the tab the click opens, from a link to a new tab or a script's `window.open`, and the result says which. With no new tab within 2 seconds it says so and stays on the current one. `closePrevious: true` (`--close-previous`) also closes the tab the click came from. It is refused in attach mode, and with `"sharing": "tabs"` (the background server's) from a tab the session did not open itself, so a tab of the person's or of another session's is never closed.
