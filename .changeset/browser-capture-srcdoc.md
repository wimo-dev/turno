---
"turno-browser": patch
---

`browser_capture` reads the site of a frame without a host of its own (a `srcdoc` or `about:blank` frame, its URL with or without a `?` or `#` part) from the origin of its document, as the frame reports it. Such a frame whose document is the top page's site is kept with `frames` "top", and its request bodies are kept. One whose document is another site's (inside a frame of another site, or an `about:blank` frame another site navigated) is left out and its request bodies are withheld, as are those of a frame whose origin is opaque or cannot be read. Such a frame's requests are listed once its origin is read, so they can come after later ones.
