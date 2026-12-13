---
"turno-browser": patch
---

On Windows, exporting or importing a session, clearing a site's data, `turno browser login` and `turno browser remove` wait for a Chrome that has ended but still holds the identity's profile while it goes, as a launch already does. This happens when an MCP client ended the server that drove it, such as right after `turno browser replay`. When the wait runs out they say, as the launch does, that the Chrome has ended and is still shutting down, and to try again in a moment; `remove` then removes nothing of the identity instead of leaving its profile half deleted.
