---
"turno-browser": patch
---

`browser_capture` withholds the request body of a sign-in: anything a tab sends once `browser_login` filled it or a vault value was typed in it, until the tab closes, and any form, JSON or multipart body with a field named like a credential. The docs page on what turno stores names what the capture keeps and its two limits.
