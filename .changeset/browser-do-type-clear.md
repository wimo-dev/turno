---
"turno-browser": minor
---

`turno-browser do <id> type <ref> <text> --slowly --clear` empties the field before it types into it key by key, in one `browser_batch` call; `--slowly` alone keeps the text the field holds. `--clear` without `--slowly` is refused, since a plain `type` already replaces the field's text.
