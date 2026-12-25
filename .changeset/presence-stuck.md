---
"turno-browser": minor
---

At `presence: visual` and `balanced` the edge light now says when a session looks stuck: after the same call on the same target failed three times in a row, the light on its pages turns red, stops turning and pulses slowly, with the badge `looks stuck`, until an action of that session works (a read that works does not count). The count is the live view timeline's; without the live view the server keeps the same count itself.
