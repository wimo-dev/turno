---
"turno-browser": patch
---

The pace tells the agent's fetch and XHR requests from the page's own on Windows too. It pairs each request with Chrome's report of who began it: a report stamped more than a margin after turno-browser's clock read as it saw the request belongs to a later request. The margin was 2 ms everywhere, and on Windows Node's clock can run up to one timer tick (15.6 ms) behind the one Chrome stamps its reports with, so an agent's request could lose its own report and count as the page's own: the default gap did not stop it. On Windows the margin is now 20 ms; elsewhere it stays 2 ms. The wider margin has a limit on Windows: when Chrome never reports a page's request, an agent's request to the same URL that begins within 20 ms of it can have its report taken by the page's, which then counts as the agent's, while the agent's counts as the page's own after 1.5 s.
