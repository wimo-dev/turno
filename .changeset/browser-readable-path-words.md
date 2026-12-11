---
"turno-browser": patch
---

A masked path segment is hidden in the rest of a tool result, a page title included, only when the segment before it names a credential or a one-time link (`/reset/<token>`, `/invite/<token>`, `/session/<id>`). Any other masked segment is hidden inside URLs only, so a page whose own name looks random to the URL mask keeps its title readable in the tab list.
