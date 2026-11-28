---
"turno-browser": patch
---

The Chrome of an identity that turno-browser opens, for an agent or for `login`, no longer shows the yellow "unsupported command-line flag: --disable-blink-features=AutomationControlled" bar under the toolbar. Chrome puts that bar only on the first tab of the window it starts with, so turno-browser opens a new tab and closes that first blank one. The flag stays, so `navigator.webdriver` is still false, and the page gets back the height the bar took.
