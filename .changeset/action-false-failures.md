---
"turno-browser": patch
---

A click that was done is no longer reported as failed: when the page it started loading has not answered by the action timeout, the result says the click was done and not to click again (it was `ELEMENT_GONE` or `ELEMENT_NOT_STABLE`). A click on a target that never stops moving (a carousel, an animation that loops) happens once where the target is, when it is the topmost element at its center, instead of failing with `ELEMENT_NOT_STABLE`.
