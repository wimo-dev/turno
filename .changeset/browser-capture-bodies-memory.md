---
"turno-browser": minor
---

`browser_capture` reads no more bodies once the server's captures hold 128 MB of them between them, and none while the server's heap is past 75 % of its old generation; `### Capture` counts the bodies left unread for memory. `get` saves a request's bodies to a file with `filename`. The file is written through the same workspace path check as other saved files, and it holds the text redacted as it reads at that moment, the request line included, never the raw bodies. Nothing deletes the file.
