---
"turno-browser": patch
---

A stored value or a vault value that holds a UTF-16 code unit without its pair no longer makes cookie and storage reads fail. Its percent-encoded forms are masked as a browser writes them, with U+FFFD in place of that unit.
