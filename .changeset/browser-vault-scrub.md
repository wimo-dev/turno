---
"turno-browser": minor
---

Vault values stay out of the files turno writes too: the server's stderr (a background server's `server.log`) goes through the redactor, a fatal error that ends the server included, and a vault value of up to 64 characters (fewer when most are symbols) is matched character by character in any mix of these encodings (as typed, percent escapes in either case and encoded twice, `+` for a space, JSON and `util.inspect` escapes, HTML entities), so a site that echoes the password in its address under any name shows the mark, also when the page writes it unencoded and the browser escapes only some characters. `turno-browser scrub <id> [--dir <path>]... [--dry-run] [--json]` replaces the vault's values in files written before the server knew them: the identity's state folder (`server.log`, `.playwright-mcp` snapshots and logs), its flows, and the folders given.
