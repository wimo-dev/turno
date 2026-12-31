---
"turno-browser": patch
---

browser_login stops, empties what it filled and submits nothing when the page removes the password input and the input found in its place already holds a value the call filled, such as a PIN, instead of filling the password over it.
