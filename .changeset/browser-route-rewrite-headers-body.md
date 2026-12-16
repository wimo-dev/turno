---
"turno-browser": patch
---

`browser_route_rewrite` also sets or removes request headers (never `Cookie`, `Authorization`, `Proxy-Authorization` or `Host`, and only valid names and values) and edits a text POST body, and leaves any request that carries a vault value unchanged.
