---
"turno-browser": patch
---

The wait after an action no longer hangs on a child frame that never answers its DOM check (an iframe whose navigation never commits, a frame of another site whose script never yields): each frame's check races its time limit plus 250 ms, a child that answers late counts as still and is not asked again in that action, and a main frame that answers late counts as busy.
