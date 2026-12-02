---
"turno-cli": patch
---

On Linux without a desktop (over SSH or on a server), signing in from a profile's session no longer starts processes until the machine runs out of memory. `turno open` now prints the link there instead of handing it to `xdg-open`, which had passed it back to `turno open` through `BROWSER`, and launchers set `BROWSER` only in a session with a display, so the agent prints links itself. `turno open` also takes `turno-open` out of the `BROWSER` it passes on (a browser of your own stays), and refuses with a clear message if another `turno open` started it.

`turno doctor` on Linux now finds Google Chrome or Chromium on `PATH` (`google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`, or `TURNO_CHROME_BIN`), warns when `TURNO_CHROME_BIN` does not name a program, says that links are printed when there is no display, and warns when `BROWSER` points at `turno-open` there.
