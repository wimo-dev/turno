---
"turno-browser": patch
---

A call whose page opens a dialog (an `alert` as the page loads, say) now answers at once with the dialog in its result when the browser runs in a window or in attach mode. It used to wait for the dialog to be answered, which the agent can only do once the call has returned, so the call ran into the client's timeout. The checks turno runs on the page after a call (password fields, a passkey prompt, your own input in the window) now stop as soon as a dialog opens.
