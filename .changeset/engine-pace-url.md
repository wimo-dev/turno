---
"turno-browser": patch
---

`createPace().admit` rejects with a `TypeError` on a URL that is not http or https, or that does not parse. Such a URL used to be admitted at once without counting against any budget, while the docs said every admitted request counts.
