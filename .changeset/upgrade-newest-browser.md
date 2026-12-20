---
"turno-cli": patch
---

`turno upgrade` updates turno-browser when turno itself is already the newest: it compares the installed turno-browser with the newest on the same channel and updates it by the rules of `turno upgrade --finish` (with the tool that installed turno, else it prints the command; `--dry-run` only prints it). `turno upgrade --check` names that release, and `turno upgrade --check --json` has a new field, `browser`: `current`, `latest` and `updateAvailable` of turno-browser, or null when turno has a newer release, turno-browser is not installed, or the registry does not answer for it.
