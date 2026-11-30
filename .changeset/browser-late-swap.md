---
"turno-browser": patch
---

Typing into a search box that the page swaps for its own widget no longer fails now and then with `ELEMENT_GONE` when the new box comes a little after the click, as Wikipedia's search sometimes does on a slow machine. When no field holds the focus a quarter second after the click, or the page takes the clicked box away while turno-browser reads it, turno-browser now looks once more, for up to a second, with the same rules as before: the click must have gone through, and the old and the new field must both be plain search boxes. A field that never comes back still fails fast.
