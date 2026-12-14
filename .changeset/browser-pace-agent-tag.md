---
"turno-browser": patch
---

While an identity has a pace, the agent's code runs in the page under a URL of the server's own: `browser_evaluate` (as a step of a batch, a flow or a replay too), `browser_evaluate_page`, and the page code of `browser_run_code_unsafe` (`evaluate`, `$eval`, `evaluateAll` and `waitForFunction`). This is what lets turno tell the agent's requests from the page's own. Tool results, and the file `browser_evaluate` saves with `filename`, leave that URL out, so an error in the agent's code tells its line and column as with no pace. A page function that the agent's code calls can see that URL in `new Error().stack`, and a trace (`browser_start_tracing`) keeps the code as it was sent, that URL included.
