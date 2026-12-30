---
"turno-browser": patch
---

A check this browser does not answer itself is no longer handed to the solver as a task it cannot take: with the DataDome, PerimeterX or GeeTest switch off, or without consent, `browser_solve_captcha` used to send a malformed request to the configured solver (an empty task type, or a Turnstile task for a widget with no site key). It now says the page's check is not one this browser answers and hands it to the person, as before those solvers existed. A kind the identity's policy disables also stays off even when its switch is on.
