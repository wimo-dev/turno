---
"turno-browser": minor
---

A headless Chrome gets the coherent user agent by default from its first launch, without a `login` before and for a profile without identity.json too: when turno has not read that Chrome version's client hints yet, the launch reads them with a short extra headless launch and keeps them, and the launch check runs as before. When they cannot be read or the check fails, the server's stderr says so and Chrome starts with its own user agent. A headed Chrome is unchanged, and `userAgent` in identity.json (`coherent` or `off`) still wins.
