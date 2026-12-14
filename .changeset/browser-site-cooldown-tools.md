---
"turno-browser": patch
---

While a site cools down, a tool that acts on the caller's tab of that site (a click, typing, `browser_evaluate`, `browser_run_code_unsafe`, a reload, going back or forward, a resize, a sign-in, a captcha solve, a storage write, a natural language action) fails with `SITE_COOLDOWN`, as a step of a batch or replay too; tools that read the page or leave it still run, and so does dismissing a dialog or a file chooser. A vendor's block page on a site's own pages starts its cool-down too; a captcha page with the same mark does not. The `Challenge` section of a `high` refusal says for how long the site is held.
