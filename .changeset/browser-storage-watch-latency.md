---
"turno-browser": patch
---

A page that is slow to answer the storage watch no longer withholds a script's result (a page showing a dialog is waited for at most 300 ms more); a page that never answers, or a window opened during the script, still does.
