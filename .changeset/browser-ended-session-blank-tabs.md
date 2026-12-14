---
"turno-browser": patch
---

With `"sharing": "tabs"` and the default `tabLocks.ended` (`"keep"`), the tabs a session opened itself (its first call's tab, `browser_tabs` new) that never started loading a page nor ran page code now close when mcpd says it ended, so blank tabs no longer pile up. A tab whose page is still loading, a tab `browser_evaluate` or `browser_run_code_unsafe` ran in, a popup and the browser's last tab stay. In a session with no tab yet, a first `browser_evaluate` fails with `this session has no tab yet; open <url> or tabs select <n> first` instead of opening a blank tab; `browser_run_code_unsafe` still gets a tab, since its code can navigate it.
