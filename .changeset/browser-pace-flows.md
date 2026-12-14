---
"turno-browser": patch
---

A navigation that a batch, a flow or a replay runs, a tab `browser_tabs` opens on a URL, and `browser_navigate_back` now wait for their pace slot before they go, so the navigation timeout never counts the wait. Back counts its page even when Chrome shows it from its back/forward cache, and not when it stays in its document (a `#` or a `history.pushState` away). The same stop told again in a result's `### Pace` section is one line with a count. `turno-browser show` says what a pace covers, and that the browser's HTTP cache is off while one is set.
