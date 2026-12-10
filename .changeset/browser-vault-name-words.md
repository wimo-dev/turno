---
"turno-browser": patch
---

A vault username is hidden where it stands as a whole word, in any case, instead of inside any text: the username `admin` no longer turns "administrator" into a broken mark or blocks `browser_act`. When the secret store cannot be read, the server says so on stderr and every result carries a `Vault` note until a later read succeeds.
