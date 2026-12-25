---
"turno-browser": patch
---

`browser_tabs` with `action: "list"` no longer fails when a tab closes while the tabs are read (a popup the domain policy takes back, a page that closes itself): the list runs once more while the browser is open, and a second failure comes back as it is.
