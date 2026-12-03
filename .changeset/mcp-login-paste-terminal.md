---
"turno-cli": patch
---

`turno mcp login --no-browser` reads a pasted redirect address in the terminal's raw mode when stdin and stderr are both terminals, so an address longer than 1024 bytes no longer waits until the login times out on macOS. Ctrl-C still cancels, and the pasted text is shown only on the screen, never written to a stderr that goes to a file. When pasting is off, the hint names this run's port for `ssh -L` and says when the port can change.
