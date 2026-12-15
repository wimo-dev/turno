---
"turno-browser": patch
---

`browser_press_key` and `do <id> press` type one printable character the keyboard layout has no key for (`é`, `ñ`, `ü`) instead of failing with "Unknown key": the page gets one `input` event of type `insertText`, as from an input method, and no key events. A chord with such a character (`Shift+é`) still fails, and read mode presses the character as before.
