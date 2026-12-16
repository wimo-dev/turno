---
"turno-browser": minor
---

`browser_capture` keeps response bodies when `start` has `bodies: true`, and `get` shows one request's bodies by its number in `list`. Only text bodies are kept. A body whose length says it is over 2 MB is not read. Previews are masked before they are cut to at most 256 KB. When only part of a body was kept, the preview leaves out the last 64 KB of that masked text. A capture keeps 32 MB of bodies; past that its oldest bodies go and their requests stay listed. A session cookie or storage value inside a body shows as `[masked]`.
