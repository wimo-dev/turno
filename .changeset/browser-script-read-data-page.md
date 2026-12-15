---
"turno-browser": patch
---

After `browser_evaluate` and `browser_evaluate_page`, the storage check skips top-level `data:` documents in other tabs in the script's group, and a dialog can still cause the result to be withheld if it blocks a required read of a frame from the script's origin.
