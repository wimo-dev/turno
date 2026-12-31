---
"turno-browser": patch
---

browser_solve_captcha: when reCAPTCHA's own click opens the image grid and `captchaLocal.recaptcha-grid` is off, the task goes to the configured solver again, as it did in 0.31.1, instead of failing with the grid's refusal. The grid's model still runs when the switch is on.
