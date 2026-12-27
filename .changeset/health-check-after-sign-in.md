---
"turno-browser": patch
---

The session health check with `--health-text` now also passes when a hidden copy of the text comes first in the page, such as a closed menu, and a visible element whose whole text is those words, not a link, button, label or other control, renders later. A NEEDS_AUTH result no longer refuses `browser_login` or `do <id> login <site>`, which are the way to fix it. Every other tool except `browser_close` keeps failing until the check passes, after a sign-in that sent the form or on a call made once the NEEDS_AUTH is a minute old, and `browser_close` ends that browser so `turno-browser login` can run. A new server checks again instead of trusting a NEEDS_AUTH an earlier one left.
