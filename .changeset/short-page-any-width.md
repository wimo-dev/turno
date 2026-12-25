---
"turno-browser": patch
---

The challenge detector decides whether a page is short (1,500 characters or less, where a phrase in the body counts) from the text the page has at any window width: an element its breakpoint classes hide at the width it is read at but show at another still counts. Since 0.27.0 a docs page whose contents are shown only on narrower screens read as short at a 1280 pixel window, and a word such as "captcha" in its prose made it a captcha page. A real short challenge page still counts, and text hidden at every width still does not.
