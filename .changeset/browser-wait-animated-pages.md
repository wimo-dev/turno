---
"turno-browser": patch
---

Clicks on pages that keep changing are no longer slower than before 0.11.0. Since 0.11.0, a page that a script changes on every frame (a counter, a ticking clock, a progress bar, a carousel) never looked done to the wait after an action, so a click that sent a request took about 6 seconds and a link to such a page about 11 seconds, against about 1 and 0.6 seconds with Playwright's own wait. Once the action's requests are done, the wait now stops where Playwright's would: half a second (`settle`) after the last request, or after a navigation at the page's `load` event or half a second after the click, whichever is later. Those clicks now take about 0.6 seconds, and a spinner that the answer replaces within that time is still waited for. Calm pages keep the faster wait.
