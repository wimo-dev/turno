---
"turno-browser": minor
---

The challenge detector reads breakpoint classes at the page's own width: `classifyPage` uses the page's viewport width (1200 pixels, as before, when the page has no viewport of its own), and `classifyChallenge(html, { width })` takes one. So a message in `hidden xl:block` counts on a page 1280 pixels wide, as on a page opened with Playwright's default viewport. Bootstrap 3's `visible-*` and `hidden-*` classes are read as the ranges they are (xs below 768, sm to 991, md to 1199, lg from 1200). A variant named after a member every JavaScript object has (`constructor:hidden`, `toString:hidden`) is no breakpoint, so it no longer hides the element.
