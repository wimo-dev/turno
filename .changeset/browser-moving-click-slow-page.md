---
"turno-browser": patch
---

The one click turno makes on a target that never stops moving is reported as made when the page it starts answers slowly. When that click sent the page somewhere (a neighbour's link, a router, a frame that targets the top page) and the new page took longer than the click's own time, the click failed, and the agent got `ELEMENT_GONE: Could not click ... the element is no longer on the page`, which invites a second click. It now gets `ELEMENT_NOT_STABLE`, saying turno clicked once and cannot confirm the click reached the target (`confirmed: false`), or `Clicked` when the page went to the target's own address. A click that fails without sending the page anywhere is still reported as not made.
