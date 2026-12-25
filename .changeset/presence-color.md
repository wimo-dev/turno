---
"turno-browser": minor
---

Each identity now has a color, from six palettes tuned by hand: ocean, fern, violet, orchid, moss and slate. By default it is the one the identity's id hashes to, so it stays the same on every machine; `turno-browser set <id> --color <name>` pins one and `--color ""` unpins it. Every agent session on the identity shares it. `show` and `status --json` print it. It goes into identity.json as `color`, in format 19. Among a command's flags the global `--color` now takes only `auto`, `always` or `never`, so `set` keeps its own.
