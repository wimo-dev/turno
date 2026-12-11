---
"turno-browser": patch
---

A click on a target that never stops moving is made where the target is on a busy machine too. Before, it could end as "could not click in time" when the action timeout ran out before Playwright's first stability check answered, or when one of turno's checks before the click took over 500 ms to find the target. A page that draws no animation frames (a hidden, minimized or covered window) gets no click: the error says turno could not tell whether the target moves.
