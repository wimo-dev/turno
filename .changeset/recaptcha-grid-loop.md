---
"turno-browser": minor
---

`browser_solve_captcha` now answers reCAPTCHA v2's image grid when the person turns `captchaLocal.recaptcha-grid` on and configured a solver: it waits for the tiles, reads the round from the widget's own traffic, asks the solver's model one question per tile, reloads when a tile lands in the band instead of guessing, and clicks the marked tiles with the browser's own pointer, within Captain's limits of five rounds and three reloads per challenge. With `captchaLocal.recaptcha-grid` off, or a policy that disables it, the browser's own click still comes first: if the widget then asks for its grid and a solver is configured, the grid is the solver's task; without a solver, the refusal names the grid. Without a solver the checkbox's answer stands and the grid goes to the person.
