---
"turno-browser": patch
---

A new tab the agent opens with `browser_tabs` no longer reads as failed when the tab it came from shows a dialog. The call watchdog answers a call still running a second after a dialog opened on the session's tab with that dialog, and it judged `browser_tabs` by the tab it began on: a new tab whose page took more than a second came back as "browser_tabs did not finish once the page opened a dialog" while the tab opened anyway. `browser_tabs` new is no longer cut short by a dialog, any other `browser_tabs` call is judged by the tab it is on when that second runs out, and a `browser_tabs` call that runs out the limit names the tab it is on. The tab list a result shows, in every result once more than one tab is open, no longer waits on the title of a tab whose popup shows a dialog (the popup's dialog holds its opener's scripts too): that tab is listed without its title.
