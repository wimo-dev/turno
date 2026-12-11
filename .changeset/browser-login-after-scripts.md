---
"turno-browser": patch
---

`browser_login` refuses a page where the agent ran a script, until the server restarts: a page of an origin where `browser_evaluate` or `browser_run_code_unsafe` ran (in a batch or a replay too, an about:blank window counting with its opener's origin), every page while a route the agent added with `browser_route` is active and, after it is removed, a page of an origin that loaded something while it was, in any browser context, and every page once `browser_run_code_unsafe` ran. A flow that types a value from the secret store is refused on the same pages. `browser_navigate`, `browser_tabs` and the steps of a batch or a replay refuse a `javascript:` or `vbscript:` URL in a `url` argument, and, for an identity whose policy turns `evaluate` off, a `data:` URL too. Against an agent that runs scripts, an identity policy that turns `evaluate` and `run_code` off is what keeps the vault's values from it; this refusal is a second defense.
