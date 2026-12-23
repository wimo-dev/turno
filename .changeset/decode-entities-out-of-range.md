---
"turno-browser": patch
---

`classifyChallenge` and `classifyPage` no longer throw on a page with a numeric character reference past U+10FFFF (`&#x110000;`, `&#1114112;`): such a reference stays as written, and the page gets its verdict.
