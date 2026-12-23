---
"turno-browser": minor
---

Update patchright-core to 1.66.1. `browser_route` now accepts `resourceType`, `abort` and `bodyFile`.

Behavior change: a script in the page's isolated world no longer counts as a user gesture, so `window.open`, clipboard access and fullscreen fail there. To keep them working, run that script in the page's own world: `browser_evaluate_page`, or `{ isolatedContext: false }` in agent code.

Behavior change: in agent code, `page.evaluate` and `handle.evaluate` take the world in their options argument. The world as a separate last argument, as in `page.evaluate(fn, arg, undefined, false)`, now fails with "Too many arguments". To keep it working, write `page.evaluate(fn, arg, { isolatedContext: false })`.

Behavior change: in agent code, `$eval` and `waitForFunction` now run in the isolated world, where the page's own globals are not visible. To keep reading them, pass `{ isolatedContext: false }`.

Behavior change: a `browser_route` that only changes request headers now passes the request on to later routes and rewrite rules instead of sending it to the site at once. Check the routes that match the same requests as a header route.

Behavior change: Chrome for Testing moves to a new build, and the one installed before is no longer found. To keep using it, run `turno-browser install-browser` again.
