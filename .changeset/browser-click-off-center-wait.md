---
"turno-browser": patch
---

With humanize `off`, a click now lands inside its target instead of on its exact center on a busy machine too. The target's size was read with a 100 ms limit, and when the browser was slow to answer, the click quietly went back to Playwright's exact center. Now the size of a target that is already on the page is read until the browser answers (at most the call's timeout, 3 seconds at most), and a target not on the page yet still gets Playwright's own click, which waits for it.
