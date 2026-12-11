---
"turno-browser": patch
---

`browser_login` refuses a page where the agent ran a script, for as long as the server runs: a page of an origin where `browser_evaluate` or `browser_run_code_unsafe` ran (in a batch or a replay too, an about:blank window counting with its opener's origin), every page while a route the agent added with `browser_route` is active and, after it is removed, a page of an origin that loaded something while it was, in any browser context, and every page once `browser_run_code_unsafe` ran. A flow that types a value from the secret store is refused on the same pages. No tool opens a `javascript:` or `vbscript:` URL, and an identity whose policy turns `evaluate` off opens no `data:` URL. Against an agent that runs scripts, an identity policy that turns `evaluate` and `run_code` off is what keeps the vault's values from it; this refusal is a second defense.
