---
"turno-browser": minor
---

`browser_solve_captcha` now answers reCAPTCHA v2's image grid when the person turns `captchaLocal.recaptcha-grid` on and configured a solver: it waits for the tiles, reads the round from the widget's own traffic, asks the solver's model one question per tile, reloads when a tile lands in the band instead of guessing, and clicks the marked tiles with the browser's own pointer, within Captain's limits of five rounds and three reloads per challenge. Without a solver the checkbox's answer stands and the grid goes to the person.
