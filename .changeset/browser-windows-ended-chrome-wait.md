---
"turno-browser": patch
---

On Windows, a server that starts Chrome on an identity whose Chrome has ended but is still going waits for it to let go of the profile, up to 60 seconds after its five checks of the lock, instead of reporting after 5 seconds that "another Chrome" uses the identity. When an MCP client ends a server, Windows ends the server's Chrome with it, and that Chrome keeps the profile's lockfile until it has finished going: under a second on an idle machine, up to 51 seconds with every core busy. The process table still lists it while `process.kill(pid, 0)` no longer finds it, which is how the wait tells it from a running Chrome. If it is still there after the wait, about 65 seconds into the launch, the error says the Chrome is still shutting down, with its pid. The startup sweep leaves such a Chrome alone (there is nothing to stop) and no longer says it closed it, and `doctor` reports it as ending instead of left running.
