---
"turno-browser": patch
---

`keepSessionCookies` on WebKit is said the same way everywhere. `show` and `status` say on the session cookies line that the setting has no effect with WebKit, instead of that the cookies are kept. `turno-browser set`, `show` and `status` count WebKit picked by identity.json `engine`, by `TURNO_BROWSER_WEBKIT=on` or by an mcp.toml server's own `--engine webkit`; when the identity also starts on Chrome, `show` and `status` say both. `set --json` carries the line in a new `warnings` list, and `set --dry-run` prints it. A WebKit start writes the line only once it goes through, so a refused start shows only its refusal.
