---
"turno-cli": patch
---

mcpd now keeps the newest OAuth login of a remote server. It saves a refreshed token only if the login in the secret store is still the one it refreshed, so a `turno mcp login` or `turno mcp logout` made while a refresh is on the wire wins. `turno mcp login` tells a running mcpd, which uses the new login from the next call instead of up to a minute later.

`turno mcp logout` asks a running mcpd first: mcpd lets a refresh in flight finish, stops using the login, and revokes tokens it holds that the secret store does not have (unless `--no-revoke`). Logout then revokes the token in the store and removes it. It now says whether mcpd is not running, did not answer in time, or could not be reached. If a refresh still finishes after logout removed the login, mcpd revokes what it got (unless `--no-revoke`). Requests mcpd makes to discover a server, refresh a token or revoke one now give up after 10 seconds.

When mcpd stops with tokens the secret store did not accept, its log says whether a new login is needed (the server rotated the refresh token) or not (the stored refresh token still works), also when the store does not answer within the 3 second limit.

`turno mcp login` takes a protected resource's `resource` only when it is the server's URL, or the origin when the metadata is served at the origin's root, as RFC 9728 section 3.3 asks; a parent path is refused with a message that names both. The `iss` of the authorization response may also be the issuer exactly as the authorization server's metadata writes it, when the protected resource lists it with a trailing slash.
