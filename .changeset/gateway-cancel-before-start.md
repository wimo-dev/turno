---
"turno-cli": patch
---

The gateway does not send a tool call, a `subscriptions/listen` stream's resource subscriptions or a `resources/subscribe` whose client goes away while the gateway starts the server. A 2026-07-28 client that closes the request during that start, or a 2025-11-25 session that cancels a subscribe, leaves nothing running or subscribed upstream.
