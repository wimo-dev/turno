---
"turno-browser": patch
---

The challenge detector reads a tag's attributes the way a browser does: names in any case, the first of a name wins, values quoted or not, and a word inside another attribute's value stays part of that value. A title that says "type=radio", a `data-type="file"` or an autocomplete hint in another attribute no longer decides a verdict, and an unquoted `style`, `class` or `id` now counts. On 47 saved pages from real sign-in flows no verdict changes.
