---
"turno-browser": patch
---

A headless Chrome draws the agent cursor only while someone watches. With `cursor: "auto"` and the live view on, a call that begins while no one has the live view or the side panel open sends no drawing protocol calls and measures no element before a click, typing or hover, so those calls run faster. Someone who opens the view gets the cursor from the next call on. The recordings of such unwatched headless calls no longer show Chrome's highlight or the red box of a failed step. A browser with a window and `cursor: "on"` draw as before, and the drawing steps that remain no longer hold up the call.
