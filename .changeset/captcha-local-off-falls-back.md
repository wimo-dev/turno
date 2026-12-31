---
"turno-browser": patch
---

browser_solve_captcha: a DataDome, PerimeterX or GeeTest check takes the call from the Turnstile, reCAPTCHA or hCaptcha checkbox beside it only when this browser will play it: its switch on, consent, a pointer, and for GeeTest the native addon. Otherwise the checkbox answers, as it did in 0.30.0, and the refusal that names the local check stands when there is no checkbox. A GeeTest switch left on fallback no longer sends the solver an empty Turnstile task. The interstitial wait honours the identity's policy.
