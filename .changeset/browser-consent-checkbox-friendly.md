---
"turno-browser": patch
---

Under the identity's consent, `browser_solve_captcha` also clicks Friendly Captcha's start button (its first release) with the browser's own input, and waits up to 30 seconds for the token. A widget that has its token already, or is at work on its own, gets no click and no log line. The second release, whose button is in a frame, still goes to the solver or to the person.
