---
"turno-browser": patch
---

A browser action reads each element it names once before it acts: the last-click check, the refusal to type into a password or one-time code field, the secret values a recording hides and the flow step a recording keeps share that read instead of each reading the element again (a click on a selector the agent wrote, rather than a snapshot ref, keeps its own read for the last-click check). A recorded flow's element and its fingerprint are the same as before. The flow the identity records by itself (`record.flows`) and the action cache are written after the result, each file's writes in call order; the server's close waits for them, and a write that fails is logged without failing a later call. After a call, the read of the page's sensitive fields runs beside the read of the stored session values, and both still end before the result is masked.
