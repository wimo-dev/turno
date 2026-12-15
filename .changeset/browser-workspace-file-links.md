---
"turno-browser": patch
---

A file name that resolves outside the workspace through a link is refused, for every file a tool writes where the agent names it (a screenshot, a PDF, `browser_evaluate`'s file, a network request's file). So is a file name that is a link itself, and the file is opened without following a link where the platform allows it.
