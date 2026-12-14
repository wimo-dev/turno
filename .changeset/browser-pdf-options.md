---
"turno-browser": minor
---

`browser_pdf_save` takes Chrome's print options: `format`, `landscape`, `printBackground` and `preferCSSPageSize` (both off unless set, as before), `margin`, `scale` (0.1 to 2), `pageRanges` and `media` (`print` or `screen`). A bad value is refused before the page prints, and on a browser that is not Chromium the call says it needs one.
