---
"turno-browser": minor
---

`turno-browser do <id> pdf` saves the tab as a PDF with `browser_pdf_save`'s print options as flags (`--format`, `--landscape`, `--margin`, `--scale`, `--page-ranges`, `--media`, `--background`, `--css-page-size`; a bad value is refused before it connects) and prints its path: `--out <file>`, or a file in the temporary folder.
