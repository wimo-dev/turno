---
"turno-browser": patch
---

The default coherent user agent in a headless Chrome stays on when the client hints it read cannot be kept on disk, and kept client hints that name another Chrome version are read again and replaced instead of failing the launch check on every launch. A read that fails is not tried again until the server restarts.
