---
"turno-browser": minor
---

At `presence: visual` and `balanced` the edge light now says when a session looks stuck: after the same call on the same element failed three times in a row, the light on its page turns red, stops turning and pulses slowly, with the badge `looks stuck`, until a call of that session works. The count is the live view timeline's; without the live view the server keeps the same count itself.
