---
"turno-browser": minor
---

`turno-browser export` now carries the identity's settings (identity.json: locale, languages, region, time zone, humanize level, resources, sharing and the rest) next to its session, and `turno-browser import` restores them, keeping the importing identity's own creation date. Settings that belong to the machine (`browser`, `attach`, `keychain`) and settings that use secret store items (`keychain:<item>` references) are left out; import lists what it restored and what it left out, and why. Exports made by older releases still import, and say that they hold no settings.
