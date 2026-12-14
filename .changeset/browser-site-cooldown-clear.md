---
"turno-browser": patch
---

`turno-browser reputation <id> --clear-cooldown <site>` lets the person end a site's cool-down from their own terminal once it works for them again, for a server already running too; `reputation` shows the minutes left in a `cooling` column and `cooldownUntil` per site in `--json`. A batch step's `expect.url` is no longer refused as a request to a cooling site.
