---
"turno-browser": patch
---

The flow the identity records by itself (`record.flows`) and the action cache are written after the call's result, each file's writes in call order. `browser_flows` and `browser_replay` wait for a flow's pending write, so they see the step just taken; a removed flow is not written back; the server's close waits for every write, and a write that fails is logged without failing a later call. A browser action reads each element it names once before it acts, and the last-click check, the refusal to type into a password or one-time code field, the secret values a recording hides and the flow step a recording keeps share that read; a recorded flow's element and its fingerprint are the same as before. After a call, the read of the page's sensitive fields runs beside the read of the stored session values, and both still end before the result is masked.
