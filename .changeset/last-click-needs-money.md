---
"turno-browser": patch
---

The last-click rule no longer stops "Submit order" or "Place order" on a plain form where no money changes hands, such as the demo pizza form on httpbin.org. Such a button is clicked by the agent only when turno can read the whole page, open shadow roots and same-origin frames included, and finds no sign of a payment: no amount in any currency (zero included), no card fields or payment provider, no checkout or payment address, and no checkout words. A cross-origin frame, a closed shadow root, a canvas or an image could hold a price, so the click is still left to you. Amounts are also read in more forms, such as "29,99 €", "USD 10", "S/ 150.00" or "MX$1,234.56", so the banner shows the right total.
