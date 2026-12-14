---
"turno-browser": minor
---

`turno-browser do <id> tools` lists the tools the identity's server lists, and the ones its policy or a capability turns off with the server's refusal; `do <id> call <tool> --help` prints that tool's parameters, types, required ones, defaults and enum values; an identity.json that is not valid makes both fail with its path. Neither starts the background server or a browser: both work the list out the way the server does when it starts.
