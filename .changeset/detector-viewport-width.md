---
"turno-browser": minor
---

The challenge detector reads breakpoint classes at the page's own width: `classifyPage` uses the page's viewport width (1200 pixels, as before, when the page has no viewport of its own), and `classifyChallenge(html, { width })` takes one. So a message in `hidden xl:block` counts on a page 1280 pixels wide.
