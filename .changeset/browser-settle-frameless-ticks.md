---
"turno-browser": patch
---

The wait after an action no longer ends early when the page draws no frames for a moment. It watches for two still animation frames, each the next frame or 50 ms, whichever comes first. A page that makes its change inside its frames changes nothing while they are held back, so two 50 ms ticks without a frame used to count as still, and the wait reported `settled` before the change. A busy machine can hold frames back for a few hundred milliseconds. A tick with no frame since the one before now counts only once the page has drawn none for 300 ms; past that the wait ends as before, so frames held back a little longer than 300 ms can still end it early. A hidden page, which draws no frames, is unchanged. A page that draws about a frame a second, as one behind its popup can, now waits about 350 ms where it waited 100 ms.
