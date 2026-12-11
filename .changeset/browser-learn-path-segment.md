---
"turno-browser": patch
---

A masked path segment is hidden in the rest of a tool result, a page title included, only when a segment before it names a credential or a link that carries a secret (`/reset/<uid>/<token>`, `/invite/<org>/<token>`, `/files/<id>`, `/s/<id>`), or once the same value shows up under a credential's name. Any other masked segment is hidden inside URLs only, so a page whose own name looks random to the URL mask keeps its title readable in the tab list.
