---
"turno-browser": patch
---

A headless Chrome draws the agent cursor only while someone watches. With `cursor: "auto"` and the live view on, a call that begins while no one has the live view or the side panel open draws nothing and measures no element, so clicks, typing and hovers run without the drawing round trips (about 120 ms a click in the bench's measure). Someone who opens the view gets the cursor from the next call on. A browser with a window and `cursor: "on"` draw as before, and the drawing steps that remain no longer hold up the call.
