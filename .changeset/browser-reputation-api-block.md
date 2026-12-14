---
"turno-browser": patch
---

The reputation log records a fetch or XHR of the page's own site refused with 401, 403, 406 or 429 as an `api-block` line: the page's host, the request's host, its path without the query (three segments at most, each one written as `*` unless it is a version such as `v2` or a lowercase word; a plain lowercase word, such as a user name in the path, is kept), the status, and the confidence `possible`. When the log passes 1 MiB, these lines are dropped first, oldest first, so they never push out a challenge page's line. `turno-browser reputation` counts them in each site's total, and `--json` also in `apiBlock`.
