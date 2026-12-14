---
"turno-browser": patch
"turno-cli": patch
---

`turno-browser do` and `turno browser do` remove the `.lock` file of a saved session together with the session when its owner has exited. A command killed while it held the lock left the file behind for good.
