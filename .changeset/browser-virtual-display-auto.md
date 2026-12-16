---
"turno-browser": minor
"turno-cli": patch
---

On Linux without a display, a server that is not headless now starts its own virtual display (Xvfb) by default when Xvfb is installed, so Chrome runs headed; without Xvfb it runs headless as before and says so. `TURNO_BROWSER_VIRTUAL_DISPLAY=off` turns it off. DataDome's and PerimeterX's challenge pages are now recognized by their markup and count as a vendor's block page.
