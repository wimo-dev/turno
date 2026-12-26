---
"turno-browser": patch
---

The challenge detector decides whether a page is short (1,500 characters or less, where a phrase in the body counts) from its visible text at the common window width that shows the most text, not only at the width it is read at. Since 0.27.0 a docs page whose contents are shown only on narrower screens read as short at a 1280 pixel window, and a word such as "captcha" in its prose made it a captcha page. A block page that repeats its menu for phones and desktops is as long as one copy, so it stays short, and text hidden at every width still does not count.
