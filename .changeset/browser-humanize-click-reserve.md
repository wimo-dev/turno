---
"turno-browser": patch
---

A humanized click keeps 1 s of its call's timeout for the click itself (half of a shorter timeout). The reading pause, the wheel and the pointer's path to the target count toward the same 5 s, and on a busy machine they could use nearly all of it: a click to a far target at `full` then got a few milliseconds and timed out halfway through the press. Once only the reserve is left, the wheel stops, the pointer goes straight to the target and the press comes at once. Double clicks and hovers keep it too.
