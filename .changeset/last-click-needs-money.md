---
"turno-browser": patch
---

The last-click rule no longer stops "Submit order" or "Place order" on a form where no money changes hands. A button that names a purchase is left to you only when the page shows evidence of a payment: an amount, card fields or a payment provider's frame, a checkout or payment address (URL), or a checkout's words such as "Payment method" or "Order summary". A demo order form with no price, such as the pizza form on httpbin.org, is now clicked by the agent; every priced order and checkout is still left to you.
