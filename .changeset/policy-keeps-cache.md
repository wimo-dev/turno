---
"turno-browser": patch
---

An identity with `allowedDomains` in its policy keeps Chrome's HTTP cache: a page loads its scripts, styles and images from the cache again instead of downloading them on every visit.
