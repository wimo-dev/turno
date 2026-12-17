---
"turno-browser": patch
---

Processes that make the exit salt at the same time now all end with the same one: a salt is written whole to a file of its own and linked into place, and the first link wins.
