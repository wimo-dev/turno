---
"turno-browser": minor
"turno-cli": patch
---

turno-browser-mcp takes `--role-prefilter on` (or `TURNO_BROWSER_ROLE_PREFILTER=on`): role queries with a name skip the elements whose names cannot match before computing those names. It is off unless you turn it on, because a query that names text a browser extension adds before or after an element, with a style sheet of its own, can miss that element. `turno-browser doctor` and `turno-browser show <id>` list it when an mcp.toml server turns it on, and doctor warns when it cannot apply to the installed patchright-core, in which case the driver runs as shipped.
