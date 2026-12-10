---
"turno-browser": patch
---

A click that was done is no longer reported as failed: when the page it started loading has not answered by the action timeout, the result says the click was done and not to click again (it was `ELEMENT_GONE` or `ELEMENT_NOT_STABLE`). A click on a target that never stops moving (a carousel, an animation that loops) happens once where the target is, when it is the topmost element at its center, instead of failing with `ELEMENT_NOT_STABLE`. A click on the moving target that reaches another element (the target moved between the check and the press) is cancelled and reported as `ELEMENT_NOT_STABLE` naming that element. The result says `Clicked` only when turno saw the click reach the target or the page went to the target's own link or form address (not when that address is the page's own); otherwise it says it cannot confirm the click reached it.
