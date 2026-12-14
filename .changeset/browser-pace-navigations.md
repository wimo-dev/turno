---
"turno-browser": minor
---

An identity's pace now holds a main-frame navigation until its slot and says so in the result (`### Pace`), or stops it with `PACE_LIMIT` when the slot is more than 60 s away. A `browser_navigate` call waits before it navigates, so its hold never counts toward its own timeout; a `browser_navigate` step of a batch or a flow, and back, forward and reload, are held as they go. The default gap between the agent's requests applies to the navigations of a call that acts (a navigate, a click, a script), not to what a page does by itself while a call only reads or waits, nor during a person's step. While a budget or a default gap is set, the browser's HTTP cache is off for the identity's sessions, as with any route on its requests.
