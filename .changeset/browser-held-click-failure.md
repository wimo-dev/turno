---
"turno-browser": patch
---

An action that fails while a dialog in another page of the tab's family holds the tab (a popup it opened alerts before the action's last step) says it did not finish once a dialog opened, with the dialog, instead of looking at its target for a second and reporting it gone; in a batch its line says `did not finish once a dialog opened`, as when the dialog is seen within its grace.
