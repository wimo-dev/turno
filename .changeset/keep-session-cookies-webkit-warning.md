---
"turno-browser": patch
---

`keepSessionCookies` on a WebKit identity is still written as asked, and now comes with a warning: `turno-browser set` says, when it turns the setting on or moves the identity to WebKit, that WebKit does not keep session cookies across restarts, so the setting has no effect there, and each WebKit start writes the same line to stderr.
