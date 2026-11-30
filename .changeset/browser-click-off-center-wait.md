---
"turno-browser": patch
---

With humanize `off`, a click now lands inside its target instead of on its exact center on a busy machine too. The target's size was read with a 100 ms limit, and when the browser was slow to answer, the click quietly went back to Playwright's exact center. Now the size of a target that is already on the page is read until the browser answers, and a target not on the page yet still gets Playwright's own click, which waits for it. turno-browser's own waits before a click, double click, hover, check or select (reading the target's size, bringing it into view) now come out of the call's timeout, so the call takes no longer than its timeout; a call without one caps each of those waits at 3 seconds.
