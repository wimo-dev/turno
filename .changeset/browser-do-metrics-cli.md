---
"turno-browser": patch
---

`turno-browser do <id> <action> --metrics` prints what the action cost: its tab's script, layout and style time from Chrome's `Performance.getMetrics` before and after, the long tasks the page ran meanwhile, and its renderer process's main thread busy time and JS heap growth (those two count every tab in that process). It needs Chrome; on another engine the call does not run and says so. A page a dialog holds does not answer: the action runs and the report says it was not measured.
