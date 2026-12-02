---
"turno-browser": patch
---

In attach mode, the `devtools` tools (`browser_start_tracing`, `browser_start_video`, `browser_start_recording` and the rest of that capability) and the `network` tools (`browser_route`, `browser_route_list`, `browser_unroute`, `browser_network_state_set`) are off by default, like the `storage` tools, since they act on every tab of your Chrome. They are left out of the tool list, a call to one is refused with the reason before the browser connects, and `show`, `status` and `doctor` say why each is off. A server started with `--caps` that names `devtools` or `network` does not start in attach mode, and one that lists them because it started before attach was set refuses to connect until it starts again; `--caps storage` still lists the storage tools. A call to a tool of any capability the server leaves out is now refused the same way, instead of failing as an unknown tool.

In attach mode, when the agent's own tab closes during a call and Chrome moves to one of your tabs that the agent has not selected, the result says once that the agent's tab closed, and no result shows anything of that tab (no snapshot, page section or dialog). An action whose page closed its own tab while the action ran is reported as done, not as failed, on every system. A tab of the agent's own, or one of yours it selected, is shown as before.
