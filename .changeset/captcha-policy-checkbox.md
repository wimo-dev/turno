---
"turno-browser": patch
---

Changed behavior: a checkbox whose kind the identity's policy disables (`captcha:turnstile`, `captcha:hcaptcha`, `captcha:recaptcha`) is no longer clicked or sent to a solver. browser_solve_captcha refuses and names the policy, where 0.31.1 clicked it anyway. The `recaptcha` switch's warning also says where the image grid goes now that the grid exists.
