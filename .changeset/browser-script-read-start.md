---
"turno-browser": patch
---

After `browser_evaluate` and `browser_evaluate_page`, the read of the page's web storage counts as not finished, so the script's result is not shown, when the page the script ran on closed, is no longer the page the tool acts on, or shows a document of another origin. The pages that opened before the read ended are read too, each for its own origin, and the read counts as not finished when one of them closed, did not answer in time, or showed documents of two origins. A blank page counts as of the origin of the page that opened it, and a popup starts as one, so a popup that shows another site counts as two origins. Frames of another origin inside a page are not read. `browser_evaluate` writes the file it names with `filename` once that read is done, from the result as the call shows it; before, upstream wrote it during the call.
