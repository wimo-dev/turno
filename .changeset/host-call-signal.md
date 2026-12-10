---
"turno-cli": patch
---

A Ctrl-C or SIGTERM that reaches turno just as it starts ssh for a host call now stops that ssh too. turno listens for the signal before it spawns ssh, so the signal can no longer end turno by default and leave ssh running in its own process group.
