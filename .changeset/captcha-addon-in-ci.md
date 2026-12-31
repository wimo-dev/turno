---
"turno-browser": patch
---

The captcha solvers' end-to-end cases now run in CI: the browser job builds the native addon before the suites, so the slide that needs the outline scan is answered there instead of skipped, and the twin oracle runs against the real addon. A slide on a page that finds no distance now ends in a verdict after the time three misses would take, instead of waiting for the caller's own timeout.
