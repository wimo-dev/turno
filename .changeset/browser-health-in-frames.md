---
"turno-browser": patch
---

The session health check finds its text or selector in any iframe of the page of the same site (`inbox.example.com` in `www.example.com`), one the page adds after it loads included; a frame of another site never counts, so an app that lives in a frame of its portal can be checked from the portal's URL. The docs now give the form of a snapshot ref: `e12` on a tab's first page, `f3e12` once the tab has gone on to another page and in an iframe; a script that picks refs out of a snapshot matches `ref=(f\d+)?e\d+`.
