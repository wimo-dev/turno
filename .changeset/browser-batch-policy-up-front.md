---
"turno-browser": patch
---

`browser_batch` is refused before any step runs when one of its steps would be refused by the identity's policy because of its arguments (a blocked host for `browser_navigate` or a new tab, an isolated context, a file inside turno's folders). Before, the earlier steps ran first.
