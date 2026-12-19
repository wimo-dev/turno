---
"turno-core": patch
---

A command group takes only its own subcommands: a subcommand named like a property every object has (`constructor`, `toString`, `__proto__`) is now reported as unknown, with the group's usage, instead of crashing.
