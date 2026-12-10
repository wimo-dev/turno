---
"turno-core": minor
"turno-cli": minor
"turno-browser": minor
---

`TURNO_SECRET_STORE=command:<absolute path>` names a secret helper, a program of your own (over a cloud secret manager, Vault or a password manager's CLI), that keeps every secret turno and turno-browser store instead of the Keychain, the Secret Service or DPAPI: the browser vault, the `keychain:` items of identity.json and mcp.toml, and OAuth logins. turno runs it as `get|set|remove <name>`, with values only on stdin and stdout, and never falls back to the system store when it fails. Both doctors show the helper, and fail on a value that names no usable store.
