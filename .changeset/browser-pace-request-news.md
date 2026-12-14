---
"turno-browser": patch
---

A fetch or XHR request counts as the page's own at once, rather than after a wait for Chrome's report, on a page that cannot report its requests to turno (not Chrome) and on a new tab or popup that turno cannot hear of yet (its first moment, before turno's CDP session on it is on), so a site's own request with a short timeout no longer fails there. turno waits for a report at most 1.5 s, down from 3 s. Once turno hears of a tab, its requests and its frames' wait for their report like any other's, so a burst that the agent's script starts as soon as a tab has loaded is paced in full; a request the agent's script sends before then counts as the page's own.
