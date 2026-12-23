---
"turno-browser": patch
---

`browser_solve_captcha` clicks a Turnstile or hCaptcha checkbox on a page that says the site is unavailable: the click answers the widget found there. It still makes no click on a block or locked-account page.

`classifyChallenge` names a captcha picture once when it replaces both a one-time code and an unavailable site (it listed `captcha image` twice).
