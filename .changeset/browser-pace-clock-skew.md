---
"turno-browser": patch
---

The pace tells the agent's fetch and XHR requests from the page's own on Windows too. It pairs each request with Chrome's report of who began it by comparing the report's time with its own clock, and allowed the two 2 ms; on Windows, Node's clock can run up to one timer tick (15.6 ms) behind the one Chrome stamps its reports with, so an agent's request could take a later request's place, or be left with none, and count as the page's own: the default gap did not stop it. The two clocks may now be 20 ms apart.
