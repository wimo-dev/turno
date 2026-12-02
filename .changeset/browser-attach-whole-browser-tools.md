---
"turno-browser": patch
---

In attach mode, the `devtools` tools (`browser_start_tracing`, `browser_start_video`, `browser_start_recording` and the rest of that capability) and the `network` tools (`browser_route`, `browser_route_list`, `browser_unroute`, `browser_network_state_set`) are off by default, like the `storage` tools, since they act on every tab of your Chrome. They are left out of the tool list, a call to one is refused with the reason before the browser connects, and `show`, `status` and `doctor` say why each is off. A server started with `--caps` that names one still lists it. A call to a tool of any capability the server leaves out is now refused the same way, instead of failing as an unknown tool.

In attach mode, when the agent's own tab closes during a call and Chrome moves to one of your tabs that the agent has not selected, the result says that the agent's tab closed and shows nothing of that tab (no snapshot, page section or dialog). A tab of the agent's own, or one of yours it selected, is shown as before.
