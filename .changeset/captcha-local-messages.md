---
"turno-browser": patch
---

Texts of browser_solve_captcha that changed since 0.31.1, for people who read or script against them: on a page with no answer, the failure lists the checkboxes it found ("no checkbox click (...) among Turnstile, hCaptcha, ..."); a local check held back by a policy says "off by policy" instead of "is off"; a GeeTest refusal names the missing native addon when that is what holds it back; and an interstitial check that clears without a click says the page's check went away while the browser waited, rather than naming a pointer it was never given.
