---
"turno-browser": patch
---

`browser_capture` keeps the requests of frames of the top page's site, and counts the ones of other sites' frames it leaves out; `start` with `frames: "all"` keeps those too. `clear` empties the record and the capture goes on. `list` ends with `### Capture`: how many requests it kept, dropped past its limit and left out.
