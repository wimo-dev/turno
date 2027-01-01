---
"turno-browser": patch
---

`keepSessionCookies` on WebKit is said the same way everywhere. `show` and `status` say on the session cookies line that the setting has no effect with WebKit, instead of that the cookies are kept. `turno-browser set`, `show` and `status` read the engine the way the identity starts: for an identity in mcp.toml, each of its servers' own `--engine webkit` or `TURNO_BROWSER_WEBKIT=on` in that server's env, and otherwise identity.json `engine` or `TURNO_BROWSER_WEBKIT=on` where the command runs; when one server starts it on Chrome and another on WebKit, `show` and `status` say both. `set --json` carries the line in a new `warnings` list, and `set --dry-run` prints it. A WebKit start writes the line only once it goes through, so a refused start shows only its refusal.
