---
"turno-browser": patch
---

Blocking images, fonts, media, trackers or patterns no longer turns Chrome's own HTTP cache off. Without the disk cache, Chrome blocks through its DevTools interception, which pauses only the requests a rule may block, so a warm reload loads cached files from Chrome's cache again, and a cross-site iframe or a worker is blocked too. The disk cache, or any other route in the context, still intercepts every request, and Chrome's cache stays off while one is set.
