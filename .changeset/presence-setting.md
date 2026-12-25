---
"turno-browser": minor
---

A new identity setting, `presence`, says how the agent shows itself in the browser: `off`, `auto`, `balanced`, `visual` or `fast`. `off` is the default and leaves the page untouched: Chrome draws its highlight while someone can see the browser, as before. For now `auto` and `balanced` do the same, `visual` draws the named cursor in the page and `fast` draws nothing. Set it with `turno-browser set <id> --presence <level>` or for one server with `turno-browser-mcp --presence <level>`. The `cursor` setting and `--cursor` flag still work and are deprecated: `on` is `visual`, `off` is `fast`, `auto` is `auto`. `set --cursor` writes the matching `presence`, and `doctor` says which `--presence` replaces a `cursor` left in identity.json. Every existing configuration behaves as before. A file with `presence` is format 19, so an older turno-browser on the same machine asks to be updated; `set --cursor` now writes that format too.
