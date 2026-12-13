---
"turno-browser": patch
---

A background server takes `POST /shutdown?when=idle`: it stops once no request is in flight, so the calls under way finish first. It does not wait for a session that holds the browser between calls; that session ends as the server stops. Servers from this version on advertise it in `server.json` as `stopWhenIdle`, and record `headless` when they run Chrome headless.
