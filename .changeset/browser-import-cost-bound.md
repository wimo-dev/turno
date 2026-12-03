---
"turno-browser": patch
---

`turno-browser import` takes only the key derivation parameters `export` writes: scrypt `r` 8 and `p` 1, and `N` at most 2^17, so reading a `.session` file never costs more memory than writing one (about 128 MiB). A header that asks for more is refused as damaged before any key is derived. Every export written so far uses exactly these values and still imports.
