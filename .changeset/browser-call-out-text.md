---
"turno-browser": patch
---

`do <id> call <tool> --result-only --out <file>` saves a result that has no image to the file as UTF-8 text, instead of failing with "returned text only". That is how to save what `browser_network_requests` and `browser_network_request` return, and the help of `call` says so: the background server refuses their `filename` argument, since the folders it may write to are turno's own.
