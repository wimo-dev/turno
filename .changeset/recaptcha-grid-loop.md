---
"turno-browser": minor
---

`browser_solve_captcha` settles what happens when reCAPTCHA v2 answers the browser's own checkbox click (`captchaLocal.recaptcha`) with its image grid. A solver is configured with identity.json `captcha`, or with `TURNO_BROWSER_CAPTCHA_ENDPOINT` and `TURNO_BROWSER_CAPTCHA_KEY`.

- With `captchaLocal.recaptcha-grid` on (or `fallback`) and a solver that does not read tiles, the grid goes to the person. The call fails, says the solver cannot read the grid's tiles, and points to `browser_request_human`. The task-api solver, the only one turno-browser ships, does not read tiles.
- With `captchaLocal.recaptcha-grid` off, or a policy that disables it, and a solver configured, the challenge goes to the solver as a token task.
- With no solver configured, the call fails and names the grid.
- The grid itself is played only for a solver that declares `tiles: true`. turno-browser ships no such solver.

Without the click, a configured solver answers the widget as it always did.
