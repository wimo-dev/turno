---
"turno-browser": minor
"turno-cli": patch
---

A headed Chrome on a Linux machine with no display: `TURNO_BROWSER_VIRTUAL_DISPLAY=on` or `turno-browser-mcp --virtual-display` makes each server that has no display and is not `--headless` start an Xvfb of its own (free display number, no TCP listener, a private cookie), and stop it when it exits. `turno-browser doctor` reports the setting, whether Xvfb is installed, each server's Xvfb and one left behind, which `doctor --fix` stops.
