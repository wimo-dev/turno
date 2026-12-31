---
"turno-browser": patch
---

With `--change-waits on`, a person step with `until.selector` stops watching the open shadow root of an element the page takes out of the document. Before, the step kept that shadow root until it ended, and a change inside it still woke the step for another read. An element the page adds and takes out again right away is not watched at all.
