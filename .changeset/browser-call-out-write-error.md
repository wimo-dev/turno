---
"turno-browser": patch
---

`do <id> call <tool> --result-only --out <file>` that cannot write `<file>` now prints one line, `error: cannot write <file>: <why>` (its folder does not exist, it is a folder, no permission to write there), and exits 1, for an image and for text alike. It used to end in a stack trace.
