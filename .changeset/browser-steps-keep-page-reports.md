---
"turno-browser": patch
---

In a text result, a turno tool that runs browser tools as steps (`browser_batch`, `browser_replay`, `browser_act`, `browser_extract`, `browser_observe`, `browser_read`'s snapshot) now passes on what a step's result reported once: the Page section's console count, a status that is not 2xx or a crashed page, for the page the step reported on, and the Events section's lines such as new console entries, with the ones that follow each other in one log file joined into one range. Before, the step took them and the tool's result left them out, so the agent never saw them.
