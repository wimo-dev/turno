---
"turno-browser": patch
---

`turno-browser background restart` waits for a stopped server that can still be found while it exits, then starts the new one with the same idle limit and headless Chrome, instead of failing and asking to run restart again. It waits while the background status still shows that server (the same pid and start time), so a new server that got its pid, or a pid left as a zombie, does not hold it up; after 10 s it fails and starts none. `turno-browser do` goes on when it cannot write the marker of the version note; the note then comes again on the next command. `turno-browser doctor` reads the process table once per run, for the background server, the identity's Chrome, the outdated servers and the stray Xvfb and Lightpanda processes, and gives a server whose command line the table does not show (Windows hides another user's) no stop command. With `--fix` it reads the table once for the stray processes; each identity's Chrome sweep reads its own.
