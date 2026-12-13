---
"turno-browser": patch
---

`browser_act`, `browser_extract` and `browser_observe` stop when the tab shows a dialog, or a popup of the tab or the page that opened it does, and list the dialog under `### Modal state`, for the agent to answer with `browser_handle_dialog`. The dialog holds the tab's scripts, and these tools read the page for the model before each step, so a step that opened an alert, in the tab or in a popup, left the call without an answer: the server does not time these tools out. The model cannot answer a dialog itself.
