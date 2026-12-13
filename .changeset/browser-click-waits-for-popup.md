---
"turno-browser": patch
---

The wait after an action waits for a popup the action opens (`window.open`, a link with `target="_blank"`) until the popup has reached `DOMContentLoaded` and its page is still, as it waits for a navigation of the page itself. Before, it ended once the page that acted was still, so a click whose popup answered more slowly than that came back without the new tab in its result, and without the dialog the popup opened as it loaded; the agent learned of them only on its next call. A popup the page opens later than `settle` after the action is not waited for. `settleAfter` in `turno-browser/page` does the same, and its `SettleReport` says how many popups the action opened (`popups`). `SettlePage` now includes `context()`, where a popup's first request shows before its page does; a Playwright or patchright `Page` still fits as it is.
