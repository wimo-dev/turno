---
"turno-browser": patch
---

On a second sign-in step whose username input is disabled or read-only and already holds the vault's username, browser_login leaves it as it is and fills the password, instead of timing out on the username; one that holds another username stops the call with nothing filled.
