---
"turno-browser": minor
---

An identity's pace now covers its pages' fetch and XHR requests too. Each is held until its budget's slot, or stopped with `PACE_LIMIT` when that slot is more than 60 s away; the default gap between the agent's requests does not apply to them.
