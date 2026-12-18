---
"turno-browser": patch
---

The wait after an action no longer runs to its limit on a page that never stops changing on its own, such as a clock, a ticker or a carousel. Before the action, turno samples which parts of the page keep changing, in an isolated world the page cannot see, until the action's first click, key, wheel or fill. After the action it leaves those parts out and waits only for the action's own changes. On a page the action navigated to or opened, a part that changes in more than three frames in a row is left out. Nodes the action adds always count, and so does a change the action makes to another part of a node that was already changing. `settleAfter` in `turno-browser/page` waits the same way. A child frame, a hidden page, an action with no click, key, wheel or fill (a hover) and a page that starts changing only after the action count every change, as before.
