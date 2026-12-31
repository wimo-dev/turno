---
"turno-browser": minor
---

New control: the identity's policy can turn off one captcha kind with `captcha:<kind>` in `policy.disabled`, for every kind `browser_solve_captcha` knows today (the checkbox kinds, reCAPTCHA v3, the local checks and the full page; the interstitial is not among them yet, see #1172). The tool then refuses that kind and names the policy: it neither clicks it nor sends it to a solver, a grid the policy names goes to the person instead of the solver, and on a page with several checkboxes the first one the policy allows answers. `set --disable` and the docs list the valid kinds, and an unknown one is refused with that list. The whole `captcha` feature still turns the tool off. A policy with a captcha kind is written as format 22 of identity.json, and an older build refuses the file as one from a newer turno-browser. The `recaptcha` switch's warning also says where the image grid goes now that the grid exists.
