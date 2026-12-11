---
"turno-browser": minor
"turno-cli": patch
"turno-core": patch
---

`browser_login` fills a one-time code a site sends by email or SMS: `TURNO_BROWSER_CODE_HELPER=command:<absolute path>` names a program of your own that prints the code, which `browser_login` runs when the page asks for a code and the vault holds no TOTP secret for the site. The helper gets the identity, the site, the page's origin and the time after which a code is new; the code is hidden from every result like a TOTP code. `turno-browser doctor` shows the helper and fails on one it cannot run; the server says so on stderr when it starts, and a code page's `Challenge` section and notification say so too. With a helper set, the `Challenge` section of a code page for such a site points the agent to `browser_login` instead of the person. A sign-in with nothing left to fill now fails with the reason instead of reporting an empty fill.
