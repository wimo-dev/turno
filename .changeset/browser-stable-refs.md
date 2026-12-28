---
"turno-browser": minor
"turno-cli": patch
---

turno-browser-mcp takes `--stable-refs on` (or `TURNO_BROWSER_STABLE_REFS=on`): a snapshot element keeps its ref while it stays in its document, also when its name changes, and a ref from an earlier snapshot still finds its element. A new role still gives a new ref, the ref of an element that left the page or moved into another document finds nothing, and within a tab, while the server runs, a frame never gives a ref twice, so a ref from an earlier page never finds an element of the page that replaced it. The changes after an action get smaller, since a renamed element is one changed line. It is off unless you turn it on, because a ref names the element and not what it says: a button whose text changes keeps its ref. `turno-browser doctor` and `turno-browser show <id>` list it when an mcp.toml server turns it on.
