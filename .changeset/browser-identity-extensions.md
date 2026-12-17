---
"turno-browser": minor
---

Add `extensions` to identity.json (format 18): your own unpacked Manifest V3 extensions load each time turno opens the identity's Chrome for an agent, not in the `login` window. A policy can turn them off, and a session export never carries them.
