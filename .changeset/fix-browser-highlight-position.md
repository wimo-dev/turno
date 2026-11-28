---
"turno-browser": patch
---

Chrome's highlight of the agent's target lands on the element again on a Retina screen and on a zoomed page, in the agent's window and in the live view. It was drawn at twice its place and size (or off the page) because Chrome scales the rectangle it is given by the screen's scale factor; the box is now converted with the page's layout metrics each time it is drawn.
