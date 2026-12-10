---
"turno-browser": minor
---

`turno-browser set <id> --keep-session-cookies true` (identity.json `keepSessionCookies`, format 15) keeps cookies without an expiry when Chrome closes, so a site that signs in with one still knows the identity after an idle close or after the `login` window closes. It is Chrome's own session restore, which also reopens the last session's tabs; turno closes the blank ones that would pile up. Off by default. `show` and `status` now say when a site you sign in to rests on session cookies, from a note turno keeps while the setting is off: the sign-in sites (by hand, in the vault, the health check) that had session cookies, never another site and never a cookie's name or value. With the mock keychain, whoever can read the profile folder can use a session kept this way; `keychain: "system"` ties it to the system's store.
