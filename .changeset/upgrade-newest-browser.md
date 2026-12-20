---
"turno-cli": patch
---

`turno upgrade` updates turno-browser when turno itself is already the newest: it compares the installed turno-browser with the newest on the same channel and updates it by the rules of `turno upgrade --finish` (with the tool that installed turno, else it prints the command; `--dry-run` only prints it). `turno upgrade --check` names that release, and `turno upgrade --check --json` has a new field, `browser`: `current`, `latest` and `updateAvailable` of turno-browser, or null when turno has a newer release, turno-browser is not installed, or the registry does not answer for it; in that last case both commands say so in one line. With `--channel`, the command `--check` suggests keeps the channel. Versions compare by semver precedence, so `1.0.0-rc-1` is older than `1.0.0-rc-2` and build metadata does not count.
