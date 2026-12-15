---
"turno-browser": patch
---

On an identity's own profile, while a site cools down, a top-level navigation or a fetch/XHR request to it is stopped whoever starts it (a link, a script, a redirect, another site's page or frame), and the result says so (as the call's error only when it is the call's own tab); `browser_navigate_back` and `browser_tabs` `new` to it fail before they go. It runs in the pace's route, registered only while a cool-down lasts, and a cool-down the person ends with `--clear-cooldown` takes the route off at the next request that finds it. Beacons, server-sent events, WebSockets, a frame's own document and requests from the server's process are not stopped; attach mode leaves the person's tabs alone.
