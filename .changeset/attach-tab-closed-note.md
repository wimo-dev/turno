---
"turno-browser": patch
---

Attach mode: when the agent's tab closes during a step of `browser_batch` or of another of turno's tools (`browser_replay`, `browser_act`) and Chrome moves to one of your tabs that the agent has not selected, the tool's result now says so, as a single tool call's result already did. The batch result shows it under Note, where it also passes on the note a step gives when a page closes its own tab and another tab of the agent's becomes current.

With a policy's `allowedDomains` and upstream's `--allowed-origins` (or `--blocked-origins`) together, the policy's domain check now runs first: an origin that `--allowed-origins` lets through no longer skips the policy's route, or the identity's blocking and cache. Upstream's routes are set when the browser starts instead of at the first browser tool call.

The engines docs now say that `show`, `status` and `doctor` read `identity.json`, so they do not reflect a server started with the `--attach` flag alone.
