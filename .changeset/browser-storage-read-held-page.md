---
"turno-browser": patch
---

In Chrome, a call no longer waits up to 750 ms for the storage guard's read of the page's web storage while a dialog holds that page. The read ends as the dialog shows when every frame of the dialog's page is of the page's origin, and that page is the page itself or a popup of it that can still reach its opener. A dialog in a frame or popup of another site, in a popup that COOP or `noopener` cut off from its opener, or in another engine does not end the read. A read that ends returns no items, and the next call reads the storage again.
