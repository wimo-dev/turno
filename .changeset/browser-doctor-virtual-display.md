---
"turno-browser": patch
---

`turno-browser doctor` on Linux without a display now suggests a virtual display (`xvfb-run -a`, or `Xvfb :99` with `DISPLAY=:99`), and when an X server of yours, such as Xvfb, is already running but `DISPLAY` is unset, it names the `DISPLAY` to set.
