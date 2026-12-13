---
"turno-cli": patch
---

A session that ends while mcpd starts its server sends nothing to that server and takes no exclusive lease, and a 2026-07-28 request closed before mcpd has identified its client is not sent either.
