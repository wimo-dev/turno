---
"turno-browser": patch
---

`browser_act` stops with the dialog when a popup a step opened alerts before that step has finished, as `browser_batch` does, instead of failing the step after its 5 second timeout as though its target were gone. The step's line says it did not finish once a dialog opened.
