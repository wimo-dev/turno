---
"turno-browser": minor
---

`presence: balanced` now lights the window's edge in the identity's palette while an agent works, as `visual` does, and leaves everything else to Chrome's own highlight: no arrow, badge or marks in the page. The light is one element in the page, in the cursor's closed shadow root, hidden while `browser_take_screenshot` runs. At that level, and at `auto`, Chrome's own pages, extension pages and the live view get nothing drawn.
