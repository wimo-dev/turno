---
"turno-browser": patch
---

The description of `browser_login` that agents read now says it submits the sign-in form unless the identity turned that off, and to click the sign-in button only when the result says nothing was submitted. Until now it told the agent to click sign in itself, which cost an extra step and could submit the form twice. `SECURITY.md` and the live view docs also match what ships: submitting is the default since 0.11.0, and the step list shows a vault value as `[vault: <site> password]` (or `username`, `one-time code`) and a password you typed as `[sensitive field]`.
