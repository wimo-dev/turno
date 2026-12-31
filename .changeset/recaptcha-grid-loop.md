---
"turno-browser": minor
---

`browser_solve_captcha` answers reCAPTCHA v2's image grid when the person turns `captchaLocal.recaptcha-grid` on and the configured solver reads tiles: it waits for the tiles, reads the round from the widget's own traffic, asks that solver one question per tile, reloads when a tile lands in the band instead of guessing, and clicks the marked tiles with the browser's own pointer, within Captain's limits of five rounds and three reloads per challenge. The task-protocol solvers turno-browser ships do not read tiles, so with them the grid is not played: the call hands it to the person and says the solver cannot read the grid's tiles. With `captchaLocal.recaptcha-grid` off, or a policy that disables it, the grid is not played and no solver is asked for it: when `captchaLocal.recaptcha` allows the click, that click comes first, and if the widget then asks for its grid the person gets it.
