---
"turno-browser": patch
---

With a proxy and a `--geolocation` point set, turno says when the point is more than 500 km from where the exit lookup places the proxy's exit, as a band (for instance a point in Paris behind an exit in Berlin), so the identity's location stays consistent with its address. It names the exit's country and time zone, never the address or a coordinate, and changes nothing. `show` and `status` list it, with the time zone and locale checks; the server says it once per set point and exit point. The salt check also leaves the salt alone when its last read finds no file, since what is there by the unlink is another process's.
