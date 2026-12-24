---
"turno-browser": patch
---

`classifyChallenge`, `classifyPage`, `detectChallenge` and `parseRebrowser` read a tag of many attributes, and a run of `<table` openings, in time that grows with the page's length. A captcha image's or a one-time-code field's attribute search took seconds on one long tag. Results are the same as before.
