---
"turno-browser": patch
---

Count paced requests from when they are sent rather than when they take their slot, for rewritten requests and agent navigations too, and stop a request when the pace log's folder cannot be written. A request that was sent but could not be saved to the pace log is reported in the call's pace section.
