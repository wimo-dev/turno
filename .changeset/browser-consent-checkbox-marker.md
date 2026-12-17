---
"turno-browser": patch
---

After its checkbox click under consent, `browser_solve_captcha` no longer takes a widget's marker for its token: a value starting with "." in the response field (Friendly Captcha writes `.UNSTARTED`, `.FETCHING` and the like until it is done) means it goes on waiting.
