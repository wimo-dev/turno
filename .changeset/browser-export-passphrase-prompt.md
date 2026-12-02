---
"turno-browser": patch
---

`turno-browser export` says the passphrase rule in its first prompt ("Passphrase, 12 characters or more"), checks the length right after the first entry, and asks again when the passphrase is too short or the second entry differs (three tries in all). A passphrase on stdin is still read once, and a short one now stops the export before Chrome opens.
