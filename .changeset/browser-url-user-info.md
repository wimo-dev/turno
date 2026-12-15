---
"turno-browser": patch
---

A URL's user info, `user:password@` or a key alone as the user (`https://<key>@host/`), now reads `[masked]` as a whole in every result and file that shows the URL, the snapshot, an evaluate result and the network tools included, and its password or a random-looking user is also replaced outside URLs. An `@` in the path, the query or the fragment stays as written. A URL whose user info reads `[masked]` is refused as a call's `url`: click the link by its ref instead.
