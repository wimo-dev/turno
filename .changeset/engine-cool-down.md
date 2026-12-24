---
"turno-browser": minor
---

`turno-browser/engine` cools a site down across the workers that share a store: `coolDown(url, { forMs, reason })` stores it, `admit` then rejects that site with the new `PaceError` code `COOLING` (with `site` and `until`), `cooling(url)` reads it and `endCoolDown(site, since)` ends it. The caller decides when to cool a site and for how long.
