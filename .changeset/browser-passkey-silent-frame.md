---
"turno-browser": patch
---

A page with a cross-site iframe that never answers a script no longer hangs `browser_evaluate`, `browser_login`, a click or any other call that acts on the page, when the passkey watch is on (a visible window, or an identity with the live view). Before such a call, the passkey watch prepares each frame of the page to notice a passkey request, and it waited for every frame. It now skips a frame that has not answered within a second, as the snapshot and the field read do, or that is not prepared within two: that frame is prepared once it answers again, and set back at once when the action is over by then. Setting the frames back no longer waits for one frame at a time, so a silent frame does not keep the others prepared.
