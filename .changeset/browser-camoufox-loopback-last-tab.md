---
"turno-browser": patch
---

With the Camoufox engine, an identity's proxy now carries requests to loopback addresses (`localhost`, `127.0.0.1`) too, as it does with Chrome; Firefox sent them without the proxy unless told otherwise. Closing the browser's last tab, as a session's `browser_close` does with `"sharing": "tabs"`, now leaves the browser open as the result says: Firefox closed its last window, and the next call could open no page.
