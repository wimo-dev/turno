---
"turno-browser": patch
---

`classifyChallenge`, `classifyPage` and `detectChallenge` read a page of many unclosed tags in time that grows with its length: 400 KB of unclosed `<a` took about 248 s and now takes milliseconds. Results are the same as before.
