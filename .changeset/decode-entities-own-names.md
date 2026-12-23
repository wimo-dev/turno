---
"turno-browser": patch
---

A page's `&constructor;` no longer decodes to the text of a JavaScript function in `classifyChallenge`, `classifyPage` and `detectChallenge`: a name that is not an HTML entity the detector knows stays as written.
