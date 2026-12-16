---
"turno-browser": patch
---

A virtual display's folder names the server that started it, so a second server in a container where turno-browser-mcp is PID 1 no longer stops the first one's Xvfb as an orphan.
