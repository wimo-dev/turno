---
"turno-browser": minor
---

`browser_navigate`, `browser_navigate_back` and `browser_tabs` with action `new` and a url now answer with the page's compact snapshot, or its table of contents on a long page, with the same refs a `browser_snapshot` right after would show. The agent acts on those refs in its next call instead of spending a turn asking for the page, and the changes an action reports afterwards are against that snapshot. The call waits for the page's document (a page restored from Chrome's back/forward cache is ready at once), then at most `settle` (500 ms by default) for the requests the page still runs and for its content to stop changing, so a page that fetches its content after loading arrives drawn; Camoufox and read mode wait for the document only. The tool descriptions say so. `TURNO_BROWSER_SNAPSHOT=full` keeps Playwright's link to the snapshot file instead.
