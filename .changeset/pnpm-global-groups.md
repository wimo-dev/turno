---
"turno-cli": patch
---

`turno browser`, `turno identity` and `turno upgrade --finish` find a turno-browser installed with pnpm 11 or later. pnpm 11 keeps each global package in its own group and links it from a shared store, so turno's own folder no longer leads to the others; when turno was installed with pnpm and no nearer folder has turno-browser, turno asks `pnpm root --global` once and looks in its groups. A turno-browser installed beside turno costs nothing extra. When `pnpm root --global` fails and turno-browser is found nowhere, these commands say so, next to "not installed". For a copy in a pnpm group, turno's own included, `turno upgrade --finish` prints the `pnpm add --global` command when it is older, and does not run it: pnpm does not say which group that command installs into.
