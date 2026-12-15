---
"turno-browser": patch
---

`press` (`browser_press_key`, `do <id> press`) with a character the keyboard has no key for, such as `é`, fails when no text field has the focus, and says nothing was typed and what has the focus. It used to report success while the browser dropped the text without a sign.
