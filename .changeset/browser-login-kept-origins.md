---
"turno-browser": minor
---

An identity whose Chrome runs on its own profile keeps the origins where `browser_login` refuses to fill because a script of the agent ran there (or loaded something while a route the agent added was active), and its later servers refuse them too: something a script left installed for a site, such as a service worker, can stay active after the browser restarts. `turno-browser clear-site <id>` lists them, and `turno-browser clear-site <id> <origin>`, with the identity's servers stopped, clears what the profile keeps for that origin except its cookies and removes the mark, so `browser_login` fills there again. What makes every page count (`browser_run_code_unsafe`, or an origin that could not be read) is not kept, and an identity in attach mode, read mode or on Camoufox keeps no origin. A `browser_request_human` step's notice that a script of the agent ran on its origin counts the kept origins too.
