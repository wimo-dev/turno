---
"turno-browser": minor
---

`turno-browser add <id> --dry-run` on an identity that exists now says it exists and that there is nothing to create, instead of "would create". The API goes to 1.16: a host of the identity commands can offer `serve <id>` (turno-cli's `turno browser serve`), which checks that the identity exists and passes the identity's sharing on.
