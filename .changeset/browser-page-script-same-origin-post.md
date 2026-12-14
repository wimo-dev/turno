---
"turno-browser": patch
---

`browser_evaluate_page` and `browser_evaluate` show the result of a script that posts or navigates its page to a page of its own origin even when the server takes long to answer, redirects included: the storage read after the script waits for the next document of that origin to commit, up to 60 s, and reads it, instead of giving up after 750 ms and withholding the result. A navigation of the page to another origin still withholds the result, now from the moment it starts rather than depending on when the read ran; a page that closes, or a dialog that holds the page, still withholds it too.
