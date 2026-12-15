---
"turno-browser": minor
---

`browser_capture` with `bodies: true` keeps request bodies too, under the same rules as response bodies. A frame of another site than the top page's never has its request bodies kept, whatever `frames` says: neither what such a frame sends, to any site and into any frame or the top page, nor what goes to it. The sender is read from the request's `Origin`, and a request whose `Origin` is `null` is not kept either.
