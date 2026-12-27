---
"turno-browser": minor
"turno-cli": patch
---

turno-browser-mcp takes `--nearest on` (or `TURNO_BROWSER_NEAREST=on`). It is off by default. With it on, an error for a target that is not on the page, such as a ref from an older snapshot or a selector that matches nothing, also lists up to 3 elements of the page now whose role and accessible name come nearest to it, each with its ref and the reason it is listed. The list comes from one page snapshot taken only on that error and limited to 500 ms; when the page does not answer in time, the error comes back as before. It shows role, name and ref only, never the value of a field. When a server has it on, `turno browser doctor` and `turno browser show <id>` say so.
