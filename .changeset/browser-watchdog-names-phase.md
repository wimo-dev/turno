---
"turno-browser": patch
---

When the call limit or a dialog answers a call that is in none of the steps turno names, and a phase of the call was open, the answer now says which phase, for example `Still pending: browser_click itself (in the wait after the action for the page to be done with it)`; other phases include the action itself, the checks turno runs on the page around it, and the reads of the page after the call. Before, it said only `browser_click itself`, which did not tell whether the click had run.
