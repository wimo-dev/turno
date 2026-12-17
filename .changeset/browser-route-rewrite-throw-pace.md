---
"turno-browser": patch
---

A request a `browser_route_rewrite` rule fails on still waits for the pace budget of its URL before it goes on unchanged, and one whose charge fails is stopped with a `PACE_ERROR` that says why.
