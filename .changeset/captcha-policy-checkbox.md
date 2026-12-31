---
"turno-browser": minor
---

New control: the identity's policy can turn off one captcha kind with `captcha:<kind>` in `policy.disabled`, for every kind `browser_solve_captcha` knows (the checkbox kinds, reCAPTCHA v3, the local checks, the interstitial and the full pages). The tool then refuses that kind and names the policy: it neither clicks it nor sends it to a solver, a grid the policy names goes to the person instead of the solver, and on a page with several checkboxes the first one the policy allows answers. `set --disable` and the docs list the valid kinds, and an unknown one is refused with that list. The whole `captcha` feature still turns the tool off. A policy with a captcha kind is written as format 22 of identity.json, so an older build does not ignore the entry. The `recaptcha` switch's warning also says where the image grid goes now that the grid exists.
