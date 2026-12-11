---
"turno-browser": patch
---

`browser_login` refuses a page where the agent ran a script since the browser started: a page of an origin where `browser_evaluate` or `browser_run_code_unsafe` ran (in a batch or a replay too), every page while a route the agent added with `browser_route` is active and, after it is removed, a page of an origin that loaded something while it was, and every page once `browser_run_code_unsafe` ran. The refusal says what to do: start the browser again, remove the routes, or let a person sign in. Against an agent that runs scripts, an identity policy that turns `evaluate` and `run_code` off is what keeps the vault's values from it; this refusal is a second defense.
