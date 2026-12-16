---
"turno-browser": minor
---

`set <id> --proxy user@host:port` sets an identity's proxy in one line: the password is asked for at a hidden prompt and kept in the secret store, never in identity.json; `--proxy -` reads the whole `user:password@host:port` line the same way.
