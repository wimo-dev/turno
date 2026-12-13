---
"turno-browser": patch
---

When the origins an identity keeps on disk cannot be read, every page counts as one where a script of the agent ran, and a `browser_request_human` step's notice now says that where the agent ran scripts could not be read, instead of saying that it ran scripts on that origin. `turno-browser clear-site --help` says that a step on a marked origin tells the person so, and that clearing the origin ends that notice too.
