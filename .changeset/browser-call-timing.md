---
"turno-browser": patch
---

`do --metrics` also prints a `timing:` line (`timing` in `--json`) that says where the call spent its time: the checks before it, the pace's hold, the action, the wait after it, what ran after the call, the redactor over the result, and the result's size in tokens. A call that asks for `_meta.metrics` gets the same phases as the result's `_meta.timing`, and each call in the live view's timeline carries them.
