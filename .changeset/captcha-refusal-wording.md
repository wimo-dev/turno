---
"turno-browser": patch
---

browser_solve_captcha says two refusals more plainly. A solver that cannot be built, because its key is not in the store, now says so and points at browser_request_human, where before the reason was the same and the sentence around it was not. A local check held back by the identity's policy names the entry that did it, captcha:<kind>, instead of only the switch whose name sits beside it.
