---
"turno-core": patch
"turno-browser": patch
"turno-cli": patch
---

`turno-browser do` and `turno browser do` keep a named session (`--session` or `TURNO_BROWSER_SESSION`) across runs of a script: the script's shell passes the session on to the agent or terminal that runs it, so every run continues in the same tab, and the session stays open after the script ends (`end` closes it). An unnamed session in a script still lasts one run.
