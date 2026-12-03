---
"turno-cli": patch
---

`turno mcp logout --help` now explains what logout does: it asks a running mcpd first, which lets a refresh in flight finish, stops using the login and revokes tokens it holds that the secret store does not have, then revokes and removes the stored login (`--no-revoke` revokes nothing). It also lists why mcpd may not be told (not running, no answer within 15 s, not reachable, or the process on its port did not prove it is your mcpd). The command itself is unchanged.
