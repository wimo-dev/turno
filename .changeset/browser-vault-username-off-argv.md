---
"turno-browser": minor
---

The vault keeps its values out of the process list and out of every result from a server's first call. `vault add --username-stdin` reads the username from the first line of stdin, before the password; on a terminal it is asked, as before. `--username <name>` still works for scripts but warns that any user of the machine can read it in the process list. And the MCP server now reads its identity's vault as it starts, and again after `vault add` or `vault rm`, so a page that shows a stored username before any `browser_login` (a session kept from before) shows `[vault: <site> username]` instead.
