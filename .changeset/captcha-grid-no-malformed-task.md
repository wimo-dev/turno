---
"turno-browser": patch
---

browser_solve_captcha's image grid no longer sends a solver service a task with an empty site key and `recaptcha-grid` as the page address. The task protocol answers a widget's token, not one question per tile, so a solver that cannot read tiles is never asked for one: the grid goes to the person instead.
