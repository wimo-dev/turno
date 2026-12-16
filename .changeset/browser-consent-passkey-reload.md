---
"turno-browser": minor
---

With `--consent full`, a page's own passkey request on a site the vault holds a passkey for goes to `browser_login` instead of a person step, and `browser_login` reloads a page a GET loaded to end that request before it signs in.
