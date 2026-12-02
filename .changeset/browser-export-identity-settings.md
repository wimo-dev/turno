---
"turno-browser": minor
---

`turno-browser export` now carries the identity's settings (identity.json: locale, languages, region, time zone, humanize level, resources, sharing and the rest) next to its session, and `turno-browser import` restores them, keeping the importing identity's own creation date. Before anything changes, import lists each setting it changes with the old and the new value (also with `--dry-run`), and what it leaves out and why: settings that belong to the machine (`browser`, `attach`, `keychain`, an engine other than `chrome`), settings that use secret store items (`keychain:<item>` references), and a value this release does not accept. The identity keeps its own policy unless `--take-policy` is passed, and an export without one never removes it. A change to `lastClick`, `proxy`, `act`, `live`, `record` or `policy` needs a yes from a person, or `--yes`, even for a new identity. Exports made by older releases still import, and say that they hold no settings.
