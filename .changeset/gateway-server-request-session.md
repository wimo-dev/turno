---
"turno-cli": patch
---

A request that a shared server sends while it handles a call (sampling, elicitation, roots) goes only to the session whose call it belongs to: the call named by `relatedRequestId` in the request's `_meta`, which must still be in flight, or else the one call in flight on that server. A server request the gateway cannot tie to a call (several calls in flight, none, or a named call that has ended) is answered with an error. An elicitation's `notifications/elicitation/complete` goes only to the session that answered that elicitation, and one with an id no session answered is dropped. A session that an `exclusive` server turns away does not join its instance, and the error for a request with several calls in flight suggests `scope = "session"` only for a server that has that setting.
