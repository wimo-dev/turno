---
"turno-cli": patch
"turno-browser": patch
---

mcpd starts every turno-browser-mcp with `TURNO_BROWSER_NAMES=turno` (a value set in mcp.toml wins), and the mcp.toml block `turno browser add` prints and `turno browser serve` writes carries it, so those servers name commands the way turno types them. After the upgrade mcpd fetches each turno-browser server's tool list once more, because the launch env is part of the key of its cached description.
