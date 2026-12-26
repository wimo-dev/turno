---
"turno-cli": patch
---

A delegated write that needs your confirmation, asked through mcpd by a client on MCP 2026-07-28 that declares elicitation, is now refused with a message that says mcpd cannot relay the confirmation on that revision and that the write can be done in the owning profile directly. Before, the message said the client did not support MCP elicitation. Nothing is run in either case.
