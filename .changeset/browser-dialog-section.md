---
"turno-browser": patch
---

A call with `_meta.dialog: true` gets a `### Dialog` section when a dialog holds the session's tab: one JSON line per dialog with its type, whether it is the tab's own or another page's of its family, that page's address, and its message as every result shows it (masked the same way, or left out when withheld). `browser_handle_dialog` with `promptText` on a dialog that takes no text (an alert, a confirm, a page-leave dialog) now fails and says so, as a call or a `browser_batch` step, where the text used to be dropped without a sign.
