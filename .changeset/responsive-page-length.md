---
"turno-browser": patch
---

The challenge detector now reads an element's class even when an earlier attribute contains text like ` class="`. It also checks narrow ranges between custom breakpoints. When there are too many distinct class lists or widths to check, it uses only the width at which the page was read. At some widths the verdict can change kind. For example, a block in the title can take precedence over an account lock message when the page is long at another width.
