---
"turno-browser": patch
---

`do <id> emulate` sets CSS media features with `browser_emulate_media`: `--color-scheme`, `--reduced-motion`, `--forced-colors` and `--contrast`, with `default` to drop one. With the background server they last for the session: `do <id> session` shows them, and `end` clears them from the session's current tab. `tabs new` and `tabs select` set the session's features in the tab they reach, and leave the others as the tab has them. Under humanize `full`, `--forced-colors active` is refused off Windows and the other features print a warning.
