---
"turno-browser": patch
---

A plain left click whose target lies under its own `<label>` (a floating label over its field) presses the field's center through the label when nothing else to click lies there. The answer is a result, not an error, and says whether the click reached the field, the label kept it, or no click was seen (in a JSON result (`_meta.json`), `confirmed` and `outcome`), and not to click again when a navigation started (a page, or a download). A press that lands on any other element is cancelled there, and when nothing reached the field or its label, the click is refused as `ELEMENT_COVERED`. Another click, a hover or a drag under the target's own label is still refused at once. An ancestor of the target inside its own button or link no longer counts as covering it. Any other element over the target is still named as `ELEMENT_COVERED`.
