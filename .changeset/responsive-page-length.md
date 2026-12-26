---
"turno-browser": patch
---

The challenge detector now reads an element's class even when an earlier attribute contains text like ` class="`. It also checks narrow ranges between custom breakpoints. When there are too many distinct class lists to check, it uses only the width at which the page was read; when there are too many breakpoint widths, it reads only the common widths.
