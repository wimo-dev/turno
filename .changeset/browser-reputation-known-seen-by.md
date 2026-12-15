---
"turno-browser": patch
---

`reputation` counts a line whose `engine` or `browser` is not a known value (an engine name, a browser turno knows, or `other`) as `unknown` in the "seen by" column and in `--json`. It used to show such a value as written: a line edited by hand, or written by another tool, could put a path or an object there.
