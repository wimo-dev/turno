---
"turno-browser": patch
---

A request that Chrome never reports to turno, such as one that a new tab or a popup starts in its first moment, counts as the page's own and no longer makes turno take a later request to the same URL for it: a page that polls a URL from its first moment is no longer stopped as the agent's, and the agent's own requests to that URL are still paced. The pairing compares the times Chrome and turno each saw a request, so it takes Chrome on the same machine as turno, sharing its clock. A call whose script had several requests stopped now says how many more were stopped, and keeps what the script returned (in JSON, under the error's `result`).
