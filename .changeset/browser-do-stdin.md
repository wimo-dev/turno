---
"turno-browser": minor
---

`do <id> -` reads one action per line on stdin and runs each in order, in the same session, as `do <id> <line>` would, printing what that command prints. The first action that fails stops the rest, and stderr names its line. Lines are split as a shell splits words (`'...'`, `"..."`), and lines that start with `#` are skipped. Every line must name a known action before the first one runs.
