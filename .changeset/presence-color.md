---
"turno-browser": minor
"turno-core": minor
"turno-cli": patch
---

Each identity now has a color, from six palettes tuned by hand: ocean, fern, violet, orchid, moss and slate. By default it is the one the identity's id hashes to, so it stays the same on every machine; `turno-browser set <id> --color <name>` (or `add`) pins one and `--color ""` unpins it. `show` and `status --json` print it. It goes into identity.json as `color`, in format 19. Among the flags of `set` and `add` the global `--color` now takes only `auto`, `always` or `never`, so they keep their own. `turno identity set browser:<id> --color` completes the palettes, and a command's completion can list values for its own flags (`values`).
