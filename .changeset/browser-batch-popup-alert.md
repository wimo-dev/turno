---
"turno-browser": patch
---

`browser_batch` returns with the dialog when a popup an action opened alerts before that action has finished, as a call of its own does, instead of failing the action after its 5 second timeout as though its target were gone. The action's line says it did not finish once a dialog opened, and the actions after it do not run. An action of a tool whose call of its own is not answered that way, such as `browser_wait_for`, runs to its end.
