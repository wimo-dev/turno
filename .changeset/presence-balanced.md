---
"turno-browser": minor
---

`presence: balanced` now lights the window's edge in the identity's palette while an agent works, as `visual` does, and leaves everything else to Chrome's own highlight: no arrow, badge or marks in the page. The light is one element in the pages the agent works in, in the cursor's closed shadow root, hidden while `browser_take_screenshot` runs; a live view pause greys it there and adds nothing to other tabs. At every level Chrome draws for (`off`, `auto`, `balanced`), Chrome's own pages, extension pages and the live view get nothing drawn and no protocol session.
