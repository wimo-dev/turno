---
"turno-browser": minor
---

`turno-browser set <id> --keep-session-cookies true` (identity.json `keepSessionCookies`, format 15) keeps cookies without an expiry when Chrome closes, so a site that signs in with one still knows the identity after an idle close or after the `login` window closes. It is Chrome's own session restore, which also reopens the last session's tabs; turno closes the blank ones that would pile up. Off by default. `show` and `status` now say when a site you sign in to rests on session cookies, from a note of host names turno keeps after each page load (never a cookie's name or value).
