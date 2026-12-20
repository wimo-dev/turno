---
"turno-browser": patch
---

The wait after an action no longer reports `unsettled` at 500 ms when it hears the action's request only after it began to watch the page, as on a busy machine. Its DOM check kept the limit of an action that starts no request (`settle`, 500 ms) even once the request came, so a page still changing at 500 ms ended the wait there with `unsettled`, the request counted and maybe still open. The wait now looks again once the action's requests are done, and gives the page `settle` from then to be still, within the limit with requests (`settle`, up to 5 s for them, and `settle` again). A page that keeps changing ends `unsettled` about `settle` after the last answer. A page that keeps changing after an action that starts no request, or whose request the wait heard on time, ends when it did before.
