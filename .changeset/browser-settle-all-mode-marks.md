---
"turno-browser": patch
---

The wait after an action no longer ends early when the action changes a part of the page that the action before it had changed while its wait counted every change (one with no usable sample, such as a script call with no input event). That wait now marks what it saw change, so the next action's wait still counts it as an action's; a part the page changes on its own may then hold the next action once.
