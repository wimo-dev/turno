---
"turno-browser": minor
---

<<<<<<< HEAD
`browser_solve_captcha` answers reCAPTCHA v2's image grid when the person turns `captchaLocal.recaptcha-grid` on and the configured solver reads tiles: it waits for the tiles, reads the round from the widget's own traffic, asks that solver one question per tile, reloads when a tile lands in the band instead of guessing, and clicks the marked tiles with the browser's own pointer, within Captain's limits of five rounds and three reloads per challenge. The task-protocol solvers turno-browser ships do not read tiles, so with them the grid is not played: the call hands it to the person and says the solver cannot read the grid's tiles. With `captchaLocal.recaptcha-grid` off, or a policy that disables it, the browser's own click still comes first when `captchaLocal.recaptcha` allows it, and a solver that cannot read tiles is never asked for the grid.
=======
`browser_solve_captcha` now answers reCAPTCHA v2's image grid when the person turns `captchaLocal.recaptcha-grid` on and configured a solver: it waits for the tiles, reads the round from the widget's own traffic, asks the solver's model one question per tile, reloads when a tile lands in the band instead of guessing, and clicks the marked tiles with the browser's own pointer, within Captain's limits of five rounds and three reloads per challenge. With `captchaLocal.recaptcha-grid` off, or a policy that disables it, the grid is not played. When `captchaLocal.recaptcha` lets the browser click, that click comes first; if the widget then asks for its grid and a solver is configured, the widget is the solver's task, a token at a time; without a solver, the refusal names the grid. Without the click, a configured solver answers the widget as it always did.
>>>>>>> origin/main
