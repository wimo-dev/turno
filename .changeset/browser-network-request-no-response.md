---
"turno-browser": patch
---

`browser_network_request` for the body or the headers of a response (`part: "response-body"` or `"response-headers"`, with or without `filename`) is an error when the request has no response, instead of an empty result and no file. A request still waiting is told to be waited for (`browser_wait_for`) and asked for again; a failed request says it failed, with the browser's error. The request's details without `part` still come back while it waits.
