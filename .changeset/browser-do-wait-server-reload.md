---
"turno-browser": patch
---

`turno-browser do open --wait-server` tries once more when a try after a refusal runs into Chrome's own reload of its connection-error page for the same address ("interrupted by another navigation"). Chrome reloads that page by itself about 1 s after a refusal, which is about when the retry that waited 1 s starts. An interruption by another address, or one with no refusal before it, still fails.

The two addresses are compared as URLs without the fragment, so `http://localhost:5173` and `http://localhost:5173/` are the same address, while a different query, or `/app` against `/app/`, is not. As before, the last wait is cut to what is left, so one last try lands at the end of the `--wait-server` duration. A duration too long to count is refused.
