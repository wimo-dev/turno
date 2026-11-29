---
"turno-browser": patch
---

Typing into a search box that the page replaces with its own widget on the click (Wikipedia's search box, many typeaheads) works again. Since 0.13.0, `browser_type` there usually failed with `ELEMENT_GONE` after about 10 seconds; it now types into the search box that holds the focus after the click, inserted at once or key by key as before, and takes under a second on Wikipedia. The text goes to the new field only when both the old and the new field are plain search boxes, never to a field of another kind. The same applies to key-by-key typing at an explicit humanize level. When the click fails or the page is too busy to read the field in time, each key is now sent through the field itself instead of to whatever holds the focus, so text such as a password can no longer land in another field.
