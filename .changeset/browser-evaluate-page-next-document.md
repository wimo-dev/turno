---
"turno-browser": patch
---

After a `browser_evaluate` or `browser_evaluate_page` script that sends its page to its next document, the page's web storage is read anew once that document loaded, so a loaded machine no longer withholds the script's result.
