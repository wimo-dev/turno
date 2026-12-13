---
"turno-browser": patch
---

`do <id> open <url> --wait-server <duration>` tries the navigation again while nothing accepts the connection (`ERR_CONNECTION_REFUSED`), for a server that is still starting: 250 ms after the first try, then twice as long each time up to 2 s, never waiting past the duration. Any other error ends it at once; when the duration runs out it fails with how long it waited and how many tries it made.
