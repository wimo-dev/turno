---
"turno-browser": patch
---

Two messages of browser_solve_captcha changed, for people who script against them: on a page with no answer, the failure lists the checkboxes it looked for ("no checkbox click (...) among Turnstile, hCaptcha, Friendly Captcha, ..."), and when an interstitial check clears without a click the result says the page's check went away while the browser waited, rather than naming a pointer it was never given.
