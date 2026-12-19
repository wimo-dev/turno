---
"turno-browser": patch
---

The passkey watch set before an action waits for the page's own frame for up to 10 seconds. Before, it waited with no bound, so a page that held its main thread held the action for the whole call limit, and the action ran once the watch was set. Now the action is not run past 10 seconds, and the error names the step of the watch the page did not answer, as does the call limit's answer while the watch is under way. A passkey sign-in with `browser_login` and a registration with `browser_passkey_register` stop the same way, at the watch that ran past its bound: a registration before its click, a sign-in before its click or, for a later watch, after the steps it already took. Teach mode, where the person acts, still waits as long as the page takes.
