---
"turno-core": minor
"turno-cli": minor
"turno-browser": minor
---

`TURNO_SECRET_STORE=command:<absolute path>` names a secret helper, a program of your own (over a cloud secret manager, Vault or a password manager's CLI), that keeps every secret turno and turno-browser store instead of the Keychain, the Secret Service or DPAPI: the browser vault, the `keychain:` items of identity.json and mcp.toml, and OAuth logins. turno runs it as `get|set|remove <name>`, with values only on stdin and stdout, and never falls back to the system store when it fails. Both doctors show the helper, and fail on a value that names no usable store. `turno mcp daemon start` writes the variable into the gateway's service, and `turno doctor` warns when the installed service has another value than the shell. A helper that does not answer in 60 seconds is ended with everything it started, and one that is not executable is refused.
