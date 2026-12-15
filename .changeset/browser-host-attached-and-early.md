---
"turno-browser": patch
---

`turno-browser host` counts the browsers the cap counts: an attach-mode browser (your own Chrome) is shown apart as attached and not counted, and the browsers that started before a cap was set, which hold no slot, are named as such (`attached` and `beforeLimit` in `--json`).
