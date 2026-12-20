---
"turno-browser": patch
---

When the call limit or a dialog answers a call that is in none of the steps turno names, the answer now says which phase the call was in: `Still pending: browser_click itself (in the wait after the action for the page to be done with it)`, the action itself, the checks turno runs on the page around it, or the reads of the page after the call. Before, it said only `browser_click itself`, which did not tell whether the click had run.
