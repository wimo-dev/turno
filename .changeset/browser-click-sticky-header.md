---
"turno-browser": patch
---

A click, hover, typing, select or drag whose target lies under a `position: fixed` or `sticky` element, such as a site header, scrolls the target to the middle of the view once, in the top frame, before it is refused as covered, and runs if the target is clear there. When the target is still covered, the scroll is restored, including when the target's own label is what lies there; the page gets one `scroll` event per scrolled box, at the restored position. A cover over the middle of the view, such as a modal's backdrop, is refused without scrolling.
