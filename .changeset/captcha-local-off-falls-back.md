---
"turno-browser": patch
---

browser_solve_captcha: a DataDome, PerimeterX or GeeTest check takes the call from the Turnstile, reCAPTCHA or hCaptcha checkbox beside it only when this browser will play it: its switch on, consent, a pointer, and for GeeTest the native addon. Otherwise the checkbox answers, as it did in 0.30.0, and the refusal that names the local check stands when there is no checkbox. A GeeTest switch left on fallback no longer sends the solver an empty Turnstile task, on a page with a checkbox or with the slide alone. The interstitial wait honours the identity's policy, and for it fallback counts as on.

A DataDome or PerimeterX switch left on fallback is not played either, alone or beside a checkbox: fallback promises a solver step these checks do not have, so the checkbox (or the person) answers where 0.31.1 dragged. Set the switch to `on` to get that drag back.

Two messages changed from 0.30.0, for pages with nothing to answer: the failure now lists the widgets it looked for ("no checkbox click (...) among Turnstile, ..."), and the widget line counts checkboxes when the page has several ("the first of 2 on the page").
