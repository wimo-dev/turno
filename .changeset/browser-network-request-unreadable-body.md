---
"turno-browser": patch
---

`browser_network_request` for the body of a response (`part: "response-body"`, with or without `filename`) is an error, at once, when the body cannot be read, instead of an empty result and no file: a redirect, which has no body (the message names the request it led to); a body still arriving, which the browser has not reported as finished or failed, where the call used to wait for the server to finish it; a body that did not arrive in full (the connection closed early, or a navigation aborted it), with the browser's error; and a body the browser no longer holds, with the browser's error. A body that is there, and a response with no body at all (204, 304), come back as before.
