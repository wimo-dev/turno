---
"turno-browser": patch
---

`do <id> call <tool> --result-only` prints what the tool returned and nothing else: its `### Result` sections as given, or every section but the page, the code Playwright ran, the open tabs and the notes, unfenced. Notes, turno's own included, go to stderr as `note:` lines; an error prints only `error:` on stderr and exits 1; a result with an image fails unless `--out <file>` saves that one image, written before anything is printed. It does not go with `--json`.
