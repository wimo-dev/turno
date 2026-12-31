---
"turno-browser": patch
---

Texts of browser_solve_captcha that changed since 0.31.1, for people who read or script against them. On a page with no answer, the failure lists the checkboxes it found ("no checkbox click (...) among Turnstile, hCaptcha, ..."), and when a local check beside a checkbox will not be played, that failure carries both the click's reason and the local check's ("no checkbox click (...) among Turnstile, and a datadome check is on the page ..."). The widget line counts checkboxes only, so a page with two checkboxes and a slide still says "the first of 2 on the page". A local check held back by a policy says "off by policy" instead of "is off", and the GeeTest refusal keeps the `pnpm native:build` hint it already gave. An interstitial check that clears without a click says the page's check went away while the browser waited, rather than naming a pointer it was never given.
