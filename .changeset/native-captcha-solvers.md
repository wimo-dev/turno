---
"turno-browser": minor
---

`browser_solve_captcha` now answers three more widgets with the browser's own pointer, when the person turns each one on for the identity and gave consent: the GeeTest v4 slide (read from the tab's own requests and dragged by the native plan; it needs the native addon, which only a build from a source checkout has, and without it the slide goes to the person), the DataDome slider, and the PerimeterX press and hold. The DataDome drag and the PerimeterX hold are each written to the reputation log before they happen. Under its own switch and the same consent, Cloudflare's interstitial is waited out and never clicked. A reCAPTCHA v3 page is told apart and answered with what it is, without minting a token for it. A page that shows no widget this browser answers now says so with the list it does answer.
