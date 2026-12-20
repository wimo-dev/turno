---
"turno-browser": patch
---

A call that the call limit answered, or that the client cancelled, starts no action after that. Before, an action still held at that moment (a navigation the pace held until its slot, a click waiting for the page) ran later, after the agent was told the call did not finish; now it does not run, and the answer says it was not run and may be called again. An action that had already started keeps the answer it had. A batch, `browser_act` or a flow replay starts no further step the agent asked for, a snapshot or a sign-in included, and `browser_close` of a session that shares the browser's tabs closes nothing once cancelled. Only a few calls that read (`browser_snapshot`, the console and network lists, `browser_tabs` list, `browser_record` status) may still run after their call ended; any other call counts as an action. `browser_batch` and the other tools that wait by design have no call limit, so for them this applies to the client's cancel only.
