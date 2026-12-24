---
"turno-browser": patch
---

The challenge detector reads a few more class lists as a browser shows them: `visible-print` hides an element next to `visible-lg`, the generic hiding classes (`hide`, `is-hidden`, `ng-hide`, ...) are important as in the stylesheets that define them, so `is-hidden md:block` stays hidden, and a bare utility with the important mark (`hidden !block`) shows the element. A tag name with an underscore (`<my_el contenteditable>`) is read as a tag.
