---
"turno-browser": patch
---

Playwright's output folder (`.playwright-mcp`, or `--output-dir`) keeps the 200 most recently written of the files Playwright names itself (snapshots, console and network logs, screenshots and PDFs saved without a `filename`) and those written in the last hour; the others are removed, checked after a call at most once a minute per folder. Files the agent named, downloads and traces stay.
