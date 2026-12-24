---
"turno-browser": patch
---

The default coherent user agent in a headless Chrome stays on when the client hints it read cannot be kept on disk, and kept client hints that name another Chrome build are read again and replaced instead of failing the launch check on every launch. When the read fails, the default is off until the server restarts, and the note says a restart reads them again; an explicit `"userAgent": "coherent"` reads again on each launch.
