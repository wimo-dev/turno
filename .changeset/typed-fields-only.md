---
"turno-browser": patch
---

A field that keeps an outage page from reading `unavailable` is now one a person types into. A checkbox, radio, file, range or color input, a select or a button (a cookie consent, a language picker) no longer counts, in the page's own `h1` rule or in a child frame of `classifyPage`. A text area, an editable element or any input that takes text still does.
